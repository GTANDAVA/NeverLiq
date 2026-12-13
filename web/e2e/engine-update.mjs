// A Shield created with an earlier engine gets "Update protection" in My loan, signed with the passkey.
//   OLD=<earlier engine> NEW=<current engine> node e2e/engine-update.mjs   (dev server on 5179)
import { chromium } from "playwright-core";

const URL = process.env.APP_URL ?? "http://localhost:5179";
const browser = await chromium.launch({ channel: process.env.CHANNEL ?? "msedge", headless: true });
const page = await browser.newPage();
const cdp = await page.context().newCDPSession(page);
await cdp.send("WebAuthn.enable");
await cdp.send("WebAuthn.addVirtualAuthenticator", {
  options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true },
});
page.on("console", (m) => m.type() === "error" && console.log("  [console]", m.text().slice(0, 300)));

const t0 = Date.now();
const log = (s) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0).padStart(3)}s] ${s}`);
const toast = () => page.locator("#toast").textContent();
async function step(name, selector) {
  await page.locator("#toast").evaluate((t) => { t.textContent = ""; t.className = "toast"; });
  await page.locator(selector).first().click();
  for (let i = 0; i < 120; i++) {
    await page.waitForTimeout(1000);
    const t = (await toast()) ?? "";
    if (t.includes("done ✓")) return log(`${name}: ok`);
    if ((await page.locator("#toast.err").count()) > 0) throw new Error(`${name}: ${t}`);
  }
  throw new Error(`${name}: timeout`);
}
const text = async (sel) => (await page.locator(sel).innerText()).replace(/\s+/g, " ");
const { OLD, NEW } = process.env;
let failed = false;
try {
  // First visit: the app is served with the earlier engine address.
  const swap = async (route) => {
    const r = await route.fetch();
    // no-store: the second visit must load the real files, not these.
    const headers = { ...r.headers(), "cache-control": "no-store" };
    delete headers.etag;
    await route.fulfill({ status: r.status(), headers, body: (await r.text()).replaceAll(NEW, OLD) });
  };
  const js = (u) => u.port === "5179" && /\.(ts|mjs|js)$|@vite/.test(u.pathname);
  await page.route(js, swap);
  await page.goto(URL);
  await page.waitForSelector("#create");
  await step("Create passkey wallet", "#create");
  await page.goto(URL + "/#loan/A");
  await page.waitForSelector("#mkshield", { timeout: 60_000 });
  await step("Create Shield on the earlier engine", "#mkshield");
  // Second visit: the current app.
  await page.unroute(js);
  await page.reload();
  await page.waitForTimeout(8000);
  if (await page.locator("#connect").isVisible().catch(() => false)) await step("Reconnect", "#connect");
  await page.waitForSelector("#upengine", { timeout: 60_000 });
  log("the app offers the update");
  await step("Update protection", "#upengine");
  await page.waitForSelector("#upengine", { state: "detached", timeout: 60_000 });
  log("the Shield follows the current engine");
} catch (e) {
  failed = true;
  console.log("FAILED:", e.message);
  await page.screenshot({ path: "e2e/failure.png", fullPage: true });
} finally {
  await browser.close();
}
process.exit(failed ? 1 : 0);
