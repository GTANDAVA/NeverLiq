// End-to-end check of borrowing on pools B (Blend, CETES -> USDC) and C (EquitX, XLM -> xBTC) from
// the web app on testnet, with a virtual passkey. No price shock: it only opens the two loans.
//   1. dev server running: npx vite --port 5179
//   2. node e2e/pools.mjs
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
/** Wait until the page shows `selector` (the 10 s refresh redraws "My loan"). */
const until = (selector) => page.waitForSelector(selector, { timeout: 60_000 });

let failed = false;
try {
  await page.goto(URL);
  await until("#create");
  await step("Create passkey wallet", "#create");

  // Pool B: CETES from the tap, Shield on Blend pool B, deposit, borrow to 1.40.
  await page.goto(URL + "/#loan/B");
  await until("#mkshield");
  await until("#fund:has-text(\"CETES\")");
  await step("Get 20,000 test CETES", "#fund");
  await step("Create Shield on pool B", "#mkshield");
  await until("#bdep");
  await step("Deposit 20,000 CETES", "#bdep");
  await step("Borrow to health 1.40 (USDC)", "#b140");
  await page.waitForTimeout(12_000);
  log(`pool B: ${await text("#loan > .grid")} | wallet ${await text("#wallet .grid")}`);

  // Pool C: Shield on EquitX, open the CDP (XLM in, xBTC minted to health 1.40).
  await page.goto(URL + "/#loan/C");
  await until("#mkshield");
  await step("Create Shield on EquitX", "#mkshield");
  await until("#bopen");
  await step("Deposit 4,000 XLM and mint xBTC", "#bopen");
  await page.waitForTimeout(12_000);
  log(`pool C: ${await text("#loan > .grid")} | wallet ${await text("#wallet .grid")}`);

  await page.goto(URL + "/#market");
  await page.waitForTimeout(12_000);
  log(`market: ${(await text("#market")).slice(0, 700)}`);
} catch (e) {
  failed = true;
  console.log("FAILED:", e.message);
  await page.screenshot({ path: "e2e/pools-failure.png", fullPage: true });
} finally {
  await browser.close();
}
process.exit(failed ? 1 : 0);
