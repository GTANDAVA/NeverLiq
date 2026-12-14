// Passkey wallet: create, reload, reconnect; and a saved passkey that is no longer on this device.
//   dev server on 5179, then: node e2e/passkey.mjs
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const URL = process.env.APP_URL ?? "http://localhost:5179";
const browser = await chromium.launch({ channel: process.env.CHANNEL ?? "msedge", headless: true });
const page = await browser.newPage();
const cdp = await page.context().newCDPSession(page);
await cdp.send("WebAuthn.enable");
const device = async () => (await cdp.send("WebAuthn.addVirtualAuthenticator", {
  options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true },
})).authenticatorId;
const asked = [];
await page.exposeFunction("__asked", (x) => asked.push(x));
await page.addInitScript(() => {
  const get = navigator.credentials.get.bind(navigator.credentials), create = navigator.credentials.create.bind(navigator.credentials);
  navigator.credentials.get = (o) => (window.__asked({ get: o.publicKey.allowCredentials?.length ?? 0, transports: o.publicKey.allowCredentials?.[0]?.transports }), get(o));
  navigator.credentials.create = (o) => (window.__asked({ create: o.publicKey.authenticatorSelection }), create(o));
});
const toast = async (re) => {
  for (let i = 0; i < 90; i++) {
    const t = (await page.locator("#toast").textContent()) ?? "";
    if (re.test(t)) return t;
    await page.waitForTimeout(500);
  }
  throw new Error("toast: " + (await page.locator("#toast").textContent()));
};
try {
  const id = await device();
  await page.goto(URL);

  // Seen on a real PC: the key is saved, then the first signature fails.
  await page.evaluate(() => { window.__get = navigator.credentials.get; navigator.credentials.get = () => Promise.reject(new DOMException("plugin failed", "NotAllowedError")); });
  await page.click("#create");
  console.log("signature refused:", await toast(/second window|Microsoft Password Manager/));
  await page.evaluate(() => { navigator.credentials.get = window.__get; });
  await page.waitForSelector("#create:not([disabled])");
  asked.length = 0;

  await page.click("#create");
  await toast(/done ✓/);
  assert.equal(asked.find((a) => a.create).create.authenticatorAttachment, undefined, "the browser chooses where the passkey is kept");
  const gets = asked.filter((a) => "get" in a);
  assert.equal(gets.length, 1, "two windows in all: create, then one signature");
  assert.deepEqual(gets[0].transports, ["internal"], "the key is asked for on this device, not on a phone");
  const first = await page.locator("a.wallet").innerText();
  console.log("created", first);

  await page.reload();
  await page.click("#connect");
  await toast(/Connecting: done ✓/);
  assert.equal(await page.locator("a.wallet").innerText(), first);
  console.log("reconnected after a reload");

  // Our note of the wallet is gone, the kit still knows it: "Reconnect" comes back and works.
  await page.evaluate(() => localStorage.removeItem("neverliq:passkey"));
  await page.reload();
  await page.waitForSelector("#connect", { timeout: 20_000 });
  await page.click("#connect");
  await toast(/Connecting: done ✓/);
  assert.equal(await page.locator("a.wallet").innerText(), first);
  console.log("found again without our note");

  // Greg's case: the browser remembers a passkey that this device does not have.
  await page.evaluate(() => { localStorage.setItem("neverliq:key-id", localStorage.getItem("neverliq:passkey")); localStorage.removeItem("neverliq:passkey"); localStorage.removeItem("neverliq:passkeys"); });
  // The kit's own memory is gone too, as on another computer.
  await page.evaluate(async () => { for (const d of await indexedDB.databases()) indexedDB.deleteDatabase(d.name); });
  await page.reload();
  await page.waitForSelector("#create");
  assert.equal(await page.locator("#connect").count(), 0, "a passkey from an earlier version is not offered");
  console.log("old passkey: only", JSON.stringify(await page.locator("#walletbar").innerText()));
  await page.evaluate(() => localStorage.setItem("neverliq:passkey", localStorage.getItem("neverliq:key-id")));
  await cdp.send("WebAuthn.clearCredentials", { authenticatorId: id });
  await page.reload();
  asked.length = 0;
  await page.click("#connect");
  const said = await toast(/Create passkey wallet|wallet in this browser/);
  assert.equal(asked[0].get, 0, "no precise passkey is asked for, so no phone window");
  console.log("missing passkey:", said);
  await page.waitForFunction(() => !document.querySelector("#connect"), undefined, { timeout: 20_000 });
  await page.click("#create", { timeout: 20_000 });
  await toast(/done ✓/);
  console.log("new wallet", await page.locator("a.wallet").innerText());
} catch (e) {
  console.log("FAILED", e.message);
  process.exitCode = 1;
} finally {
  await browser.close();
}
