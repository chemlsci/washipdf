import assert from "node:assert/strict";
import { test } from "node:test";
import { PDFDocument, PDFName, PDFRawStream } from "pdf-lib";
import { encodeG4 } from "@/lib/ccitt";
import { encodeJbig2 } from "@/lib/jbig2";
import { openPdf, renderPage } from "./helpers";

/** 1 ビットの画像を、指定の圧縮で文字の型（ImageMask）として 1 ページに置いた PDF */
async function maskPdf(data: Uint8Array, w: number, h: number, filter: Record<string, unknown>) {
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  const im = ctx.register(PDFRawStream.of(ctx.obj({ Type: "XObject", Subtype: "Image", Width: w, Height: h, ImageMask: true, BitsPerComponent: 1, ...filter }), data));
  const page = doc.addPage([w / 2, h / 2]);
  const n = page.node.newXObject("Im", im);
  page.node.set(PDFName.of("Contents"), ctx.register(ctx.stream(`q 0 g ${w / 2} 0 0 ${h / 2} 0 0 cm /${n.decodeText()} Do Q`)));
  return doc.save();
}

test("JBIG2：文字の白黒画像が、ファクス方式（G4）より小さく、画素は 1 つも変わらない", async () => {
  const { createCanvas } = await import("@napi-rs/canvas");
  const w = 1203; // 8 の倍数でない幅も試す
  const h = 901;
  const c = createCanvas(w, h);
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = "#000";
  ctx.font = "28px sans-serif";
  for (let i = 0; i < 25; i++) ctx.fillText(`Washi PDF 和紙 JBIG2 試験の行 ${i}`, 30, 40 + i * 34);
  ctx.fillRect(w - 6, 0, 6, h); // 右端・下端に触れる黒も
  ctx.fillRect(0, h - 3, w, 3);
  const px = ctx.getImageData(0, 0, w, h).data;
  const bits = new Uint8Array(w * h);
  for (let i = 0; i < bits.length; i++) bits[i] = px[i * 4] < 128 ? 1 : 0;
  const jb = encodeJbig2(bits, w, h);
  const g4 = encodeG4(bits, w, h);
  assert.ok(jb.length < g4.length * 0.8, `JBIG2 が十分に小さくない：G4 ${g4.length} → JBIG2 ${jb.length}`);
  const a = await renderPage(await openPdf(await maskPdf(jb, w, h, { Filter: "JBIG2Decode" })), 1, 2);
  const b = await renderPage(await openPdf(await maskPdf(g4, w, h, { Filter: "CCITTFaxDecode", DecodeParms: { K: -1, Columns: w, Rows: h } })), 1, 2);
  let diff = 0;
  for (let i = 0; i < a.data.length; i += 4) if (a.data[i] !== b.data[i]) diff++;
  assert.equal(diff, 0, "JBIG2 と G4 で、描いた結果が違う");
});

test("JBIG2：真っ白・真っ黒の画像も読める", async () => {
  for (const v of [0, 1]) {
    const w = 64;
    const h = 40;
    const bits = new Uint8Array(w * h).fill(v);
    const img = await renderPage(await openPdf(await maskPdf(encodeJbig2(bits, w, h), w, h, { Filter: "JBIG2Decode" })), 1, 2);
    const center = ((img.height >> 1) * img.width + (img.width >> 1)) * 4;
    assert.equal(img.data[center] < 128, v === 1, `${v ? "黒" : "白"}にならない`);
  }
});
