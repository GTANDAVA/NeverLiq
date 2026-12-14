// Checks the Discover page: the animations, the two endings, the auction game, the real rescues, no overflow.
//   dev server on 5179, then: node e2e/discover.mjs [folder for screenshots]
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const URL = process.env.APP_URL ?? "http://localhost:5179";
const out = process.argv[2];
const browser = await chromium.launch({ channel: process.env.CHANNEL ?? "msedge", headless: true });
try {
  for (const [name, width, height, theme] of [["desktop-night", 1440, 900, "dark"], ["desktop-day", 1440, 900, "light"], ["phone-night", 390, 844, "dark"]]) {
    const page = await browser.newPage({ viewport: { width, height } });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.addInitScript((t) => localStorage.setItem("neverliq:theme", t), theme);
    await page.goto(URL);
    assert.ok(await page.locator('[data-page="discover"]').isVisible(), "Discover is the first page");
    await page.waitForSelector("#proofs table", { timeout: 60_000 });

    await page.locator("#fall").scrollIntoViewIfNeeded();
    await page.waitForFunction(() => document.querySelector("#fall-health").textContent === "1.06", undefined, { timeout: 10_000 });
    await page.click('[data-end="alone"]');
    assert.match(await page.locator("#end-alone").innerText(), /−\$\d+/);
    await page.click('[data-end="rescued"]');
    assert.ok(!(await page.locator("#end-alone").isVisible()));
    assert.match(await page.locator("#end-rescued").innerText(), /−\$7\.\d\d/);
    await page.click("#bid-start");
    await page.waitForFunction(() => parseFloat(document.querySelector("#bid-fee").textContent) >= 0.5);
    await page.click("#bid-take");
    assert.match(await page.locator("#bid-out").innerText(), /earn \$\d/);

    const links = await page.locator('#proofs a[href*="/tx/"]').count();
    assert.ok(links >= 4, "real rescues listed");
    const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    assert.ok(wide <= 0, `page overflows by ${wide}px`);
    assert.deepEqual(errors, []);
    if (out) await page.screenshot({ path: `${out}/${name}.png`, fullPage: true });
    console.log(`${name}: ok`);
    await page.close();
  }
} finally {
  await browser.close();
}
