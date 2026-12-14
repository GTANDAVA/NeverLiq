// "My loan" on the three pools, with either wallet: funds, Shield, deposit, borrow, repay. No price drop, so
// it can run while someone uses the demo.
//   dev server on 5179, then: node e2e/loan.mjs [varial|passkey] [folder for screenshots]
// Varial (ex-Freighter) is simulated: same messages as the extension, a real testnet key made for the test.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { Keypair, TransactionBuilder } from "@stellar/stellar-sdk";

const URL = process.env.APP_URL ?? "http://localhost:5179";
const mode = process.argv[2] ?? "varial";
const out = process.argv[3];
const PASS = "Test SDF Network ; September 2015";
const browser = await chromium.launch({ channel: process.env.CHANNEL ?? "msedge", headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
page.on("pageerror", (e) => console.log("  [page]", e.message));
const t0 = Date.now();
const log = (s) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0).padStart(3)}s] ${s}`);
const text = async (sel) => ((await page.locator(sel).first().innerText()) ?? "").replace(/\s+/g, " ").trim();
let signatures = 0;

if (mode === "varial") {
  const key = Keypair.random();
  await page.exposeFunction("__sign", (xdr) => {
    signatures++;
    const tx = TransactionBuilder.fromXDR(xdr, PASS);
    tx.sign(key);
    return tx.toXDR();
  });
  await page.addInitScript(({ address, PASS }) => {
    window.freighter = true; // the extension kept its old technical names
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
const debt = async () => parseFloat((await page.locator('#loan .stat:has(small:text-is("Debt")) b').innerText()).replace(/,/g, ""));

try {
  await page.goto(`${URL}/#loan/B`);
  await page.waitForSelector("#wallet [data-use]", { timeout: 60_000 });
  const choice = await text("#wallet");
  await page.goto(`${URL}/#rescuer`);
  await page.waitForSelector("#rescuer [data-use]", { timeout: 60_000 });
  assert.equal(await text("#rescuer"), choice, "both pages offer the same wallets");
  log(`same choice on both pages: ${choice}`);
  await page.goto(`${URL}/#loan/B`);
  await step("Connect", `#wallet [data-use="${mode}"]`);
  assert.equal(new globalThis.URL(page.url()).hash, "#loan/B", "stays on the chosen pool");

  for (const p of ["B", "A", "C"]) {
    await page.goto(`${URL}/#loan/${p}`);
    await page.waitForSelector("#mkshield", { timeout: 60_000 });
    await step(`${p}: test funds`, "#fund");
    await step(`${p}: create Shield`, "#mkshield");
    if (p === "C") await step("C: deposit and mint xBTC", "#bopen");
    else {
      await step(`${p}: deposit`, "#bdep");
      await step(`${p}: borrow to health 1.40`, "#b140");
    }
    await page.waitForTimeout(3000);
    log(`${p}: ${await text("#loan .grid:last-of-type")}`);
    const before = await debt();
    assert.ok(before > 0, "there is a debt");
    if (out) await page.screenshot({ path: `${out}/loan-${mode}-${p}.png`, fullPage: true });
    await page.fill("#rep", p === "C" ? (before / 2).toFixed(6) : "50");
    await step(`${p}: repay`, "#brep");
    await page.waitForTimeout(3000);
    assert.ok((await debt()) < before, "the debt went down");
    log(`${p}: debt ${before} → ${await debt()}`);
  }
  // The same wallet, already connected, on the rescuer's page.
  await page.goto(`${URL}/#rescuer`);
  await page.waitForSelector("#r-usdc", { timeout: 60_000 });
  log(`rescuer page: ${await text("#rescuer")}`);
  if (mode === "varial") log(`Varial signatures: ${signatures}`);
} catch (e) {
  log(`FAILED: ${e.message}`);
  await page.screenshot({ path: "e2e/failure.png", fullPage: true });
  process.exitCode = 1;
} finally {
  await browser.close();
}
