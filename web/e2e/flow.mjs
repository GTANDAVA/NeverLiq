// End-to-end check of the web app on testnet, with a virtual passkey.
//   1. dev server running: npx vite --port 5179
//   2. node e2e/flow.mjs
// Uses the local Edge/Chrome (no browser download) and a WebAuthn virtual
// authenticator, so no real Face ID / fingerprint prompt is needed.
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

/** Click a button and wait for the action's "done ✓" (or fail on an error toast). */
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

try {
  await fetch(`${URL}/api/shock?asset=XLM&bps=0`, { method: "POST" });   // start from the live price
  await page.goto(URL);
  await page.waitForSelector("#create");
  await step("Create passkey wallet", "#create");
  await page.goto(URL + "/#loan");
  await page.waitForSelector("#mkshield");
  log(`wallet: ${await text("#wallet .grid")}`);
  await step("Create Shield", "#mkshield");
  await step("Deposit 4,000 XLM", "#bdep");
  await step("Borrow to health 1.40", "#b140");
  log(`loan: ${(await page.locator("#loan .grid").last().innerText()).replace(/\s+/g, " ")}`);
  await page.goto(URL + "/#demo");
  await step("Demo shock XLM -24 %", '[data-shock="XLM"][data-bps="2400"]');
  await page.waitForTimeout(3000);
  await page.goto(URL + "/#market");
  await page.waitForSelector("[data-open]", { timeout: 60000 });
  log(`market: ${await text("#market table")}`);
  await step("Open rescue auction", "[data-open]");
  log("waiting until the fee reaches the vault's 2 % ...");
  for (let i = 0; i < 40; i++) {
    await page.waitForTimeout(5000);
    const m = await text("#market table");
    const fee = Number((m.match(/([\d.]+) % \/ cap/) ?? [])[1] ?? 0);
    if (fee >= 2.05) break;
  }
  log(`market: ${await text("#market table")}`);
  await step("Vault rescue", "[data-rescue]");
  await page.waitForTimeout(4000);
  log(`market after rescue: ${await text("#market table")}`);
  log(`vault: ${await text("#vault .kpis")}`);
} catch (e) {
  log(`FAILED: ${e.message}`);
  await page.screenshot({ path: "e2e/failure.png", fullPage: true });
  process.exitCode = 1;
} finally {
  await fetch(`${URL}/api/shock?asset=XLM&bps=0`, { method: "POST" }).catch(() => {});
  await browser.close();
}
