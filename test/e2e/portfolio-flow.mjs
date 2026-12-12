// ポートフォリオ（複数のファイルをまとめた PDF）を開くと中身の一覧が出て、中の PDF を開ける。表紙のページは外れる
//   node scripts/build.mjs && node test/e2e/portfolio-flow.mjs
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PDFDocument, PDFHexString, PDFName, StandardFonts } from "pdf-lib";
import { toPages } from "./_pages.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const root = process.cwd();
const outDir = join(root, "dist", ".e2e");
mkdirSync(outDir, { recursive: true });

async function mail(subject, pages) {
  const d = await PDFDocument.create();
  const f = await d.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < pages; i++) d.addPage([400, 300]).drawText(`${subject} (${i + 1})`, { x: 30, y: 250, size: 14, font: f });
  return d.save();
}
const doc = await PDFDocument.create();
const f = await doc.embedFont(StandardFonts.Helvetica);
doc.addPage([400, 300]).drawText("Open this portfolio in a portfolio-capable viewer.", { x: 20, y: 250, size: 12, font: f });
await doc.attach(await mail("Re: Workshop schedule", 2), "<2>Re- Workshop schedule.pdf", { mimeType: "application/pdf" });
await doc.attach(await mail("Workshop venue", 1), "<2>Workshop venue.pdf", { mimeType: "application/pdf" });
await doc.attach(await mail("Thanks", 1), "<3>Thanks.pdf", { mimeType: "application/pdf" });
await doc.attach(new TextEncoder().encode("note"), "<1>readme.txt", { mimeType: "text/plain" });
const ctx = doc.context;
const sent = ctx.obj({ Type: "Folder", ID: 3, Name: PDFHexString.fromText("送信済み") });
const inbox = ctx.obj({ Type: "Folder", ID: 2, Name: PDFHexString.fromText("受信トレイ"), Next: ctx.register(sent) });
doc.catalog.set(PDFName.of("Collection"), ctx.obj({ Type: "Collection", Folders: ctx.register(ctx.obj({ Type: "Folder", ID: 1, Name: PDFHexString.fromText("Mail"), Child: ctx.register(inbox) })) }));
const file = join(outDir, "portfolio.pdf");
writeFileSync(file, await doc.save());

let failed = 0;
const fail = (m) => {
  failed++;
  console.log("FAIL:", m);
};
const browser = await chromium.launch();
const page = await browser.newPage({ locale: "ja-JP" });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
await page.goto("file://" + join(root, "dist", "washi-pdf.html"));
await page.waitForSelector(".dropzone");
await page.setInputFiles('input[type="file"][accept*="pdf"]', file);
await page.waitForSelector(".portfolio-list", { timeout: 30000 });
const folders = await page.locator(".portfolio-folder h4").allInnerTexts();
if (folders.join("|") !== "（フォルダーの外）|受信トレイ|送信済み") fail(`フォルダーの並びが違う：${folders.join("|")}`);
else console.log("ok  フォルダーごとに並ぶ：", folders.join(" / "));
if ((await page.locator(".portfolio-list input[type=checkbox]").count()) !== 3) fail("PDF だけに選ぶ印が付いていない");
await page.locator(".portfolio-list input[type=checkbox]").nth(0).check();
await page.locator(".portfolio-list input[type=checkbox]").nth(1).check();
await page.locator('.modal button.btn.primary').click();
await toPages(page);
await page.waitForFunction(() => document.querySelectorAll(".card").length === 3, null, { timeout: 30000 }).catch(() => {});
const cards = await page.locator(".card").count();
if (cards !== 3) fail(`開いたページ数が違う（表紙を外して 2+1 = 3 のはず）：${cards}`);
else console.log("ok  選んだ 2 通（3 ページ）を開き、表紙は外れた");
if (errors.length) fail("ページのエラー：" + errors.join(" / "));
await browser.close();
if (failed) {
  console.log(`FAIL (${failed})`);
  process.exit(1);
}
console.log("portfolio-flow: OK");
