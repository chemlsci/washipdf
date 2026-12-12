import assert from "node:assert/strict";
import { test } from "node:test";
import { PDFDocument, PDFHexString, PDFName, StandardFonts } from "pdf-lib";
import { isPortfolio, readPortfolio } from "@/lib/portfolio";

/** 架空のメールを PDF にしたもの（1 ページ） */
async function mailPdf(subject: string) {
  const d = await PDFDocument.create();
  const f = await d.embedFont(StandardFonts.Helvetica);
  d.addPage([400, 300]).drawText(subject, { x: 30, y: 250, size: 14, font: f });
  return d.save();
}

/** 架空のポートフォリオ：表紙 1 ページ、フォルダー 2 つ（受信トレイ・送信済み）と、いちばん上に 1 通 */
export async function portfolioPdf() {
  const doc = await PDFDocument.create();
  const f = await doc.embedFont(StandardFonts.Helvetica);
  doc.addPage([400, 300]).drawText("This PDF is a portfolio.", { x: 30, y: 250, size: 14, font: f });
  await doc.attach(await mailPdf("Re: Workshop schedule"), "<2>Re- Workshop schedule.pdf", { mimeType: "application/pdf" });
  await doc.attach(await mailPdf("Workshop venue"), "<2>Workshop venue.pdf", { mimeType: "application/pdf" });
  await doc.attach(await mailPdf("Thanks"), "<3>Thanks.pdf", { mimeType: "application/pdf" });
  await doc.attach(new TextEncoder().encode("note"), "<1>readme.txt", { mimeType: "text/plain" });
  const ctx = doc.context;
  const sent = ctx.obj({ Type: "Folder", ID: 3, Name: PDFHexString.fromText("送信済み") });
  const inbox = ctx.obj({ Type: "Folder", ID: 2, Name: PDFHexString.fromText("受信トレイ"), Next: ctx.register(sent) });
  const root = ctx.obj({ Type: "Folder", ID: 1, Name: PDFHexString.fromText("Mail"), Child: ctx.register(inbox) });
  doc.catalog.set(PDFName.of("Collection"), ctx.obj({ Type: "Collection", Folders: ctx.register(root), View: "D" }));
  return doc.save();
}

test("ポートフォリオ：中のファイルを、フォルダーの道筋つきで並べる。PDF かどうかも分かる", async () => {
  const doc = await PDFDocument.load(await portfolioPdf());
  assert.ok(isPortfolio(doc));
  const items = readPortfolio(doc)!;
  const rows = items.map((e) => `${e.folder}|${e.name}|${e.isPdf}`);
  assert.deepEqual(rows, ["|readme.txt|false", "受信トレイ|Re- Workshop schedule.pdf|true", "受信トレイ|Workshop venue.pdf|true", "送信済み|Thanks.pdf|true"]);
});

test("ポートフォリオでない PDF は null", async () => {
  const doc = await PDFDocument.load(await mailPdf("x"));
  assert.equal(isPortfolio(doc), false);
  assert.equal(readPortfolio(doc), null);
});
