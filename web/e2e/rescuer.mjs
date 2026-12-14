// The rescuer's whole path on testnet, with the two wallets.
//   dev server on 5179, then: node e2e/rescuer.mjs [passkey|varial] [folder for screenshots]
// Passkey: WebAuthn virtual authenticator. Varial (ex-Freighter): the extension is simulated (same messages, a real
// testnet key made for the test), so the site's code and the transactions are the real ones.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { Keypair, TransactionBuilder } from "@stellar/stellar-sdk";

const URL = process.env.APP_URL ?? "http://localhost:5179";
const mode = process.argv[2] ?? "passkey";
const out = process.argv[3];
const PASS = "Test SDF Network ; September 2015";
const browser = await chromium.launch({ channel: process.env.CHANNEL ?? "msedge", headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
page.on("pageerror", (e) => console.log("  [page]", e.message));
const t0 = Date.now();
const log = (s) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0).padStart(3)}s] ${s}`);
const text = async (sel) => ((await page.locator(sel).first().innerText()) ?? "").replace(/\s+/g, " ").trim();
let signatures = 0;
// CUTS=0.1: one request to the RPC in ten is cut, to check the site copes.
let cuts = 0;
if (process.env.CUTS) await page.route("https://soroban-testnet.stellar.org/**", (r) =>
  Math.random() < Number(process.env.CUTS) ? (cuts++, r.abort("connectionreset")) : r.continue());

if (mode === "varial") {
  const key = Keypair.random();
  await page.exposeFunction("__sign", (xdr) => {
    signatures++;
    const tx = TransactionBuilder.fromXDR(xdr, PASS);
    tx.sign(key);
    return tx.toXDR();
  });
  await page.addInitScript(({ address, PASS }) => {
    window.freighter = true;
    window.addEventListener("message", async ({ data }) => {
      if (data?.source !== "FREIGHTER_EXTERNAL_MSG_REQUEST") return;
      const a = {};
      if (data.type === "REQUEST_ACCESS" || data.type === "REQUEST_PUBLIC_KEY") a.publicKey = address;
      if (data.type === "REQUEST_NETWORK_DETAILS") a.networkDetails = { network: "TESTNET", networkName: "Test Net", networkUrl: "https://horizon-testnet.stellar.org", networkPassphrase: PASS, sorobanRpcUrl: "" };
      if (data.type === "SUBMIT_TRANSACTION") { a.signedTransaction = await window.__sign(data.transactionXdr); a.signerAddress = address; }
      window.postMessage({ source: "FREIGHTER_EXTERNAL_MSG_RESPONSE", messagedId: data.messageId, ...a }, location.origin);
    });
  }, { address: key.publicKey(), PASS });
} else {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true },
  });
}

async function step(name, selector) {
  await page.locator("#toast").evaluate((t) => { t.textContent = ""; t.className = "toast"; });
  await page.locator(selector).first().click({ timeout: 60_000 });
  for (let i = 0; i < 120; i++) {
    await page.waitForTimeout(1000);
    const t = (await page.locator("#toast").textContent()) ?? "";
    if (t.includes("done ✓")) { await page.waitForTimeout(1500); return log(`${name}: ok`); }
    if (await page.locator("#toast.err").count()) throw new Error(`${name}: ${t}`);
  }
  throw new Error(`${name}: timeout`);
}
const shock = (bps) => fetch(`${URL}/api/shock?asset=XLM&bps=${bps}`, { method: "POST" });

try {
  await page.goto(`${URL}/#rescuer`);
  await page.waitForSelector("#offers .empty b", { timeout: 60_000 });
  log(`before: ${await text("#offers")}`);
  assert.match(await text("#v-in"), /Connect a wallet first/);
  log(`Vault: ${await text("#v-facts")} | ${await text("#v-example")}`);
  log(`pledge: ${await text("#p-facts")} | ${await text("#p-example")}`);
  assert.match(await text("#p-example"), /\+\$0\.70 once/); // 99.70 × 1 % − 0.30
  await page.fill("#p-amount", "500");
  await page.fill("#p-fee", "3");
  assert.match(await text("#p-example"), /\+\$13\.46 once/); // 498.50 × 3 % − 1.50
  assert.match(await text("#p-facts"), /After the Vault, from 3\.00 %/);
  await page.fill("#p-amount", "100");
  await page.fill("#p-fee", "1");
  assert.equal(await page.locator("#path").isVisible(), false);
  await page.click("#v-in"); // leads to the wallet choice, sends nothing
  assert.equal(await page.locator("#toast").isVisible(), false);
  await step("Connect", mode === "varial" ? '#rescuer [data-use="varial"]' : '#rescuer [data-use="passkey"]');
  assert.ok(await page.locator('[data-page="rescuer"]').isVisible(), "stays on the rescuer page");
  await step("Get test USDC", "#r-tap");
  assert.equal(await text("#r-usdc"), "1,000.00");

  await step("Lock 100 USDC in the Vault", "#v-in");
  log(await text("#v-mine"));
  await step("Take the Vault share back", "#v-out");
  await step("Lock a pledge of 100 USDC", "#p-in");
  log(await text("#p-mine"));
  assert.match(await text("#p-mine"), /99\.70 USDC from 1\.00 %/);
  if (out) await page.screenshot({ path: `${out}/rescuer-${mode}-locked.png`, fullPage: true });
  await step("Take the pledge back", "[data-unpledge]");
  log(`account: ${await text("#rescuer .grid")}`);

  await shock(2400);
  log("XLM −24 %");
  await page.waitForSelector("[data-offer-open]", { timeout: 60_000 });
  await step("Start the auction (and allow the payment)", "[data-offer-open]");
  await page.waitForSelector("[data-offer]", { timeout: 60_000 });
  log(`offer: ${await text(".offer:has([data-offer])")}`);
  if (out) await page.screenshot({ path: `${out}/rescuer-${mode}-offer.png`, fullPage: true });
  assert.match(await text(".offer .hint"), /^You can rescue now\./);
  assert.equal(await page.locator("#path .now").count(), 2);
  const gain = () => page.locator(".offer:has([data-offer]) [data-fee]").innerText().then(parseFloat);
  const before = await gain();
  await page.waitForTimeout(7000);
  assert.ok((await gain()) > before, "the reward grows on screen");
  log(`reward ${before} % → ${await gain()} %, button: ${await text("[data-offer]")}`);
  await step("Rescue with my wallet", "[data-offer]");
  await page.waitForSelector("#r-history:not([hidden])", { timeout: 60_000 });
  log(`my rescues: ${await text("#r-list tr:nth-child(2)")}`);
  log(`account: ${await text("#rescuer .grid")}`);
  if (process.env.CUTS) log(`network cuts survived: ${cuts}`);
  if (mode === "varial") log(`Varial signatures: ${signatures}`);
  if (out) await page.screenshot({ path: `${out}/rescuer-${mode}-done.png`, fullPage: true });
} catch (e) {
  log(`FAILED: ${e.message}`);
  await page.screenshot({ path: "e2e/failure.png", fullPage: true });
  process.exitCode = 1;
} finally {
  await shock(0).catch(() => {});
  await browser.close();
}
