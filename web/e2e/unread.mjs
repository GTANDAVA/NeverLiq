// When the blockchain cannot be read, the rescuer page must not claim that every loan is safe.
// Reads only, sends nothing: node e2e/unread.mjs (dev server on 5179)
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const browser = await chromium.launch({ channel: process.env.CHANNEL ?? "msedge", headless: true });
const page = await browser.newPage();
let cut = true;
await page.route("https://soroban-testnet.stellar.org/**", (r) => (cut ? r.abort("connectionreset") : r.continue()));
try {
  await page.goto((process.env.APP_URL ?? "http://localhost:5179") + "/#rescuer");
  await page.waitForTimeout(12_000);
  const text = () => page.locator("#offers").innerText();
  assert.doesNotMatch(await text(), /Every loan is safe/);
  console.log("network cut:", (await text()).replace(/\s+/g, " "));
  cut = false;
  await page.waitForFunction(() => /health|Every loan is safe/.test(document.querySelector("#offers").innerText), undefined, { timeout: 60_000 });
  console.log("network back:", (await text()).replace(/\s+/g, " "));
} catch (e) {
  console.log("FAILED", e.message);
  process.exitCode = 1;
} finally {
  await browser.close();
}
