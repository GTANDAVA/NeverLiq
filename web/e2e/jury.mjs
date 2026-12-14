// A judge alone with the public site: no key of ours, no dev server, nothing prepared.
//   npx vite build && npx vite preview --port 5180
//   node e2e/jury.mjs [folder for screenshots]     also run it while a drop runs: same button, same end
// 1. Borrower, passkey wallet: opens a loan, drops the price, touches nothing: the guardian has it rescued.
// 2. Rescuer, Varial (simulated extension, real testnet key): a loan at risk appears, they rescue it; then a
//    second one, so that a neighbour's loan has to be opened for them.
// The name neverliq.localhost makes the site behave as on a public address (no demo controls).
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { Keypair, TransactionBuilder } from "@stellar/stellar-sdk";

const URL = process.env.APP_URL ?? "http://neverliq.localhost:5180";
const out = process.argv[2];
const PASS = "Test SDF Network ; September 2015";
const browser = await chromium.launch({ channel: process.env.CHANNEL ?? "msedge", headless: true });
const t0 = Date.now();
const log = (s) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0).padStart(3)}s] ${s}`);
let page;
const text = async (sel) => ((await page.locator(sel).first().innerText()) ?? "").replace(/\s+/g, " ").trim();

async function visitor() {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("  [page]", e.message));
  return ctx;
}
async function step(name, selector) {
  await page.locator("#toast").evaluate((t) => { t.textContent = ""; t.className = "toast"; });
  await page.locator(selector).first().click({ timeout: 60_000 });
  for (let i = 0; i < 150; i++) {
    await page.waitForTimeout(1000);
    const t = (await page.locator("#toast").textContent()) ?? "";
    if (t.includes("done ✓")) { await page.waitForTimeout(1500); return log(`${name}: ok`); }
    if (await page.locator("#toast.err").count()) throw new Error(`${name}: ${t}`);
  }
  throw new Error(`${name}: timeout`);
}
const shot = async (name) => { if (out) await page.screenshot({ path: `${out}/jury-${name}.png`, fullPage: true }); };

async function borrower() {
  const ctx = await visitor();
  const cdp = await ctx.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true },
  });
  await page.goto(`${URL}/#loan/A`);
  assert.equal(await page.locator('[data-nav="demo"]').isVisible(), false, "no admin controls on the public site");
  await step("borrower: passkey wallet", '#wallet [data-use="passkey"]');
  await step("borrower: Shield", "#mkshield");
  await step("borrower: deposit", "#bdep");
  if (process.env.SMALL) { // a loan far too safe to need a rescue
    await page.locator("#bor").fill("50");
    await step("borrower: borrow 50 USDC", "#bbor");
  } else await step("borrower: borrow", "#b140");
  await shot("1-before");
  log(`the button: ${await text("#trial")}`);
  await step("borrower: price drop", "#sleep");
  log(`prices: ${await text("#prices")}`);
  await page.waitForFunction(() => /auction/.test(document.querySelector("#trial ol")?.textContent ?? ""), undefined, { timeout: 90_000 });
  await page.waitForTimeout(8000);
  log(`while asleep: ${await text("#trial .now")}`);
  await shot("2-asleep");
  await page.waitForFunction(() => /Rescued by/.test(document.querySelector("#trial")?.textContent ?? ""), undefined, { timeout: 240_000 });
  log(`diary: ${await text("#trial")}`);
  assert.match(await text("#trial"), /→ 1\.25\. You did nothing/);
  await page.waitForTimeout(3000);
  await shot("3-rescued");
  if (process.env.AGAIN) { // loan now too safe: the same button borrows first
    log(`again: ${await text("#trial .row")}`);
    await step("borrower: price drop again", "#sleep");
    await page.waitForFunction(() => /Rescued by/.test(document.querySelector("#trial")?.textContent ?? ""), undefined, { timeout: 240_000 });
    log(`diary: ${await text("#trial")}`);
  }
  await ctx.close();
}

async function rescuer() {
  const ctx = await visitor();
  const key = Keypair.random();
  await page.exposeFunction("__sign", (xdr) => {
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
  await page.goto(`${URL}/#rescuer`);
  await step("rescuer: Varial", '#rescuer [data-use="varial"]');
  await step("rescuer: test USDC", "#r-tap");
  for (const round of [1, 2]) {
    await page.waitForSelector("#drop, [data-offer-open], [data-offer]", { timeout: 60_000 });
    if (await page.locator("#drop").count()) await step(`rescue ${round}: simulate a price drop`, "#drop");
    await page.waitForSelector("[data-offer-open], [data-offer]", { timeout: 60_000 });
    log(`rescue ${round}: ${await text("#offers")}`);
    if (await page.locator("[data-offer-open]").count()) await step(`rescue ${round}: start the auction`, "[data-offer-open]");
    await page.waitForTimeout(15_000);
    await step(`rescue ${round}: rescue`, "[data-offer]");
    await page.waitForFunction((n) => document.querySelectorAll("#r-list tr").length > n, round, { timeout: 60_000 });
  }
  log(`their rescues: ${await text("#r-list")}`);
  await shot("4-rescuer");
  await ctx.close();
}

try {
  if (process.env.ONLY !== "rescuer") await borrower();
  if (process.env.ONLY !== "borrower") await rescuer();
} catch (e) {
  log(`FAILED: ${e.message}`);
  await page.screenshot({ path: "e2e/failure.png", fullPage: true });
  process.exitCode = 1;
} finally {
  await browser.close();
}
