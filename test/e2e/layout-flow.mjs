// 開いたときの画面と、左右のたたみ・下書き・画面の倍率の変化を確かめる。
//  1. 何も開いていない画面から PDF を開くと、ページの一覧ではなく 1 ページ目の編集画面になる
//  2. 右の説明（何も選んでいないとき）は既定で閉じている。ボタンで開け閉めでき、開け閉めは覚えている
//  3. 左の道具の列とページの一覧を、1 つのボタンでたためる（覚えている）
//  4. 開いただけでは下書きを残さない（読み込み直しても復元を尋ねない）。変更すると残る
//  5. 画面の倍率が変わったら、ページをその倍率で描き直す（PWA の窓を別の画面へ移したときなど）
//   node test/e2e/layout-flow.mjs
import { join } from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const root = process.cwd();
const html = "file://" + join(root, "dist", "washi-pdf.html");
const fx = (n) => join(root, "test", "fixtures", n);
let failed = 0;
const fail = (m) => {
  failed++;
  console.error("NG:", m);
};

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1400, height: 900 }, locale: "ja-JP" });
const page = await context.newPage();
await page.addInitScript(() => {
  if (localStorage.getItem("washi-pdf.autosave") == null) localStorage.setItem("washi-pdf.autosave", "on");
});
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
await page.goto(html);
await page.waitForSelector(".dropzone");

// 1
await page.setInputFiles('input[type="file"][accept*="pdf"]', fx("scan.pdf"));
await page.waitForSelector(".editor", { timeout: 30000 });
if (await page.$(".card")) fail("1: ページの一覧が出た");
const pager = await page.locator(".toolbar-sub .pager span[dir=\"ltr\"]").innerText();
if (!pager.replace(/\s/g, "").startsWith("1/3")) fail(`1: 1 ページ目ではない: ${pager}`);

// 2
if (await page.locator(".props").isVisible()) fail("2: 説明が最初から開いている");
await page.click(".help-toggle");
if (!(await page.locator(".props .help").isVisible())) fail("2: ボタンで説明が開かない");
await page.click(".help-head .icon-btn");
if (await page.locator(".props").isVisible()) fail("2: 説明の × で閉じない");
await page.click(".help-toggle");
const stored = await page.evaluate(() => localStorage.getItem("washi-pdf.help"));
if (stored !== "open") fail(`2: 開け閉めを覚えていない: ${stored}`);
await page.click(".help-toggle");

// 3
const stripW0 = await page.locator(".page-scroll, .workspace").first().evaluate((e) => e.getBoundingClientRect().width);
await page.click(".side-toggle");
if (await page.locator(".rail").isVisible()) fail("3: 左の道具の列が残っている");
if (await page.locator(".strip").isVisible()) fail("3: ページの一覧が残っている");
const stripW1 = await page.locator(".page-scroll, .workspace").first().evaluate((e) => e.getBoundingClientRect().width);
if (!(stripW1 > stripW0 + 150)) fail(`3: たたんでも文書の幅が広がらない: ${stripW0} → ${stripW1}`);
await page.click(".side-toggle");
if (!(await page.locator(".rail").isVisible()) || !(await page.locator(".strip").isVisible())) fail("3: 開き直せない");

// 5（4 で読み込み直す前に）
const cv = page.locator(".page-canvas").first();
await page.waitForFunction(() => !document.querySelector(".page-loading"));
await page.waitForTimeout(800);
const before = await cv.evaluate((c) => ({ w: c.width, css: c.getBoundingClientRect().width }));
const cdp = await context.newCDPSession(page);
await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1400, height: 900, deviceScaleFactor: 2, mobile: false });
await page.waitForFunction((w) => {
  const c = document.querySelector(".page-canvas");
  return c && c.width > w * 1.6;
}, before.w, { timeout: 10000 }).catch(() => {});
const after = await cv.evaluate((c) => ({ w: c.width, css: c.getBoundingClientRect().width, dpr: devicePixelRatio }));
if (!(after.w >= Math.round(after.css * 2) - 2)) fail(`5: 倍率 2 にしても描き直さない: ${JSON.stringify(before)} → ${JSON.stringify(after)}`);
await cdp.send("Emulation.clearDeviceMetricsOverride");

// 4
await page.waitForTimeout(2600);
await page.reload();
await page.waitForSelector(".dropzone");
await page.waitForTimeout(1500);
if (await page.locator(".modal:has-text('前回の作業')").count()) fail("4: 開いただけで、復元を尋ねた");
await page.setInputFiles('input[type="file"][accept*="pdf"]', fx("scan.pdf"));
await page.waitForSelector(".editor", { timeout: 30000 });
await page.locator('.rail button[role="tab"]').first().click();
await page.waitForSelector(".card");
const card = page.locator(".card").first();
await card.hover();
await card.locator('.card-actions button[title="右回転"]').click();
await page.waitForTimeout(2600);
await page.reload();
await page.waitForSelector(".dropzone");
await page.waitForSelector(".modal:has-text('前回の作業')", { timeout: 8000 }).catch(() => fail("4: 変更したのに、復元を尋ねない"));

if (errors.length) fail(`ページのエラー: ${errors[0]}`);
await browser.close();
if (failed) process.exit(1);
console.log("layout-flow: OK");
