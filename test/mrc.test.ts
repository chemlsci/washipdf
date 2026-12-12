import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { PDFDocument } from "pdf-lib";
import { compressImages } from "@/lib/compress";
import { defaultSettings } from "@/lib/docOps";
import { buildPdf } from "@/lib/exportPdf";
import { fixtures, loadSource, openPdf, renderPage } from "./helpers";

/** 文書の 1 ページ目を 300 dpi でスキャンしたような PDF（紙の色つき、右下に赤い丸印） */
async function scanned(file: string): Promise<Uint8Array> {
  const { createCanvas, loadImage } = await import("@napi-rs/canvas");
  const pdf = await openPdf(new Uint8Array(readFileSync(join(fixtures, file))));
  const scale = 300 / 72;
  const page = await pdf.getPage(1);
  const vp = page.getViewport({ scale });
  const c = createCanvas(Math.ceil(vp.width), Math.ceil(vp.height));
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, c.width, c.height);
  await page.render({ canvas: c as unknown as HTMLCanvasElement, canvasContext: ctx as unknown as CanvasRenderingContext2D, viewport: vp }).promise;
  const s = createCanvas(c.width, c.height);
  const sc = s.getContext("2d");
  sc.fillStyle = "#f3ecd9";
  sc.fillRect(0, 0, s.width, s.height);
  sc.globalCompositeOperation = "multiply";
  sc.drawImage(await loadImage(c.toBuffer("image/png")), 0, 0);
  sc.globalCompositeOperation = "source-over";
  sc.strokeStyle = "rgba(200,30,30,0.9)";
  sc.lineWidth = 6 * scale;
  sc.beginPath();
  sc.arc(s.width * 0.8, s.height * 0.85, 30 * scale, 0, Math.PI * 2);
  sc.stroke();
  const out = await PDFDocument.create();
  const jpg = await out.embedJpg(s.toBuffer("image/jpeg", 85));
  const p = out.addPage([vp.width / scale, vp.height / scale]);
  p.drawImage(jpg, { x: 0, y: 0, width: vp.width / scale, height: vp.height / scale });
  return out.save();
}

const compressed = async (src: Uint8Array, s: Parameters<typeof compressImages>[1]) => {
  const d = await PDFDocument.load(src);
  await compressImages(d, s);
  return d.save();
};

test("積層の圧縮：スキャンしたページが、画像を縮めるより小さく、文字はくっきり、紙の色と赤い印も残る", async () => {
  const src = await scanned("ja-libreoffice-writer.pdf");
  const jpeg = await compressed(src, { enabled: true, dpi: 150, quality: 0.8, grayscale: false });
  const mrc = await compressed(src, { enabled: true, dpi: 150, quality: 0.8, grayscale: false, mrc: true });
  assert.ok(mrc.length < jpeg.length * 0.6, `積層が十分に小さくない：${jpeg.length} → ${mrc.length}`);
  const a = await renderPage(await openPdf(src), 1, 1.5);
  const b = await renderPage(await openPdf(mrc), 1, 1.5);
  // 見た目の差（明るさの平均の差）が小さい
  let diff = 0;
  for (let i = 0; i < a.data.length; i += 4) diff += Math.abs(0.299 * (a.data[i] - b.data[i]) + 0.587 * (a.data[i + 1] - b.data[i + 1]) + 0.114 * (a.data[i + 2] - b.data[i + 2]));
  const mean = diff / (a.data.length / 4);
  assert.ok(mean < 6, `見た目が大きく変わった（明るさの差の平均 ${mean.toFixed(2)}）`);
  // 赤い印が赤いまま、紙の色が残る
  const px = (img: typeof b, fx: number, fy: number) => {
    const x = Math.round(img.width * fx);
    const y = Math.round(img.height * fy);
    const i = (y * img.width + x) * 4;
    return [img.data[i], img.data[i + 1], img.data[i + 2]];
  };
  let red = 0;
  for (let k = 0; k < 360; k += 5) {
    const t = (k * Math.PI) / 180;
    const [r, g] = px(b, 0.8 + (Math.cos(t) * 30) / 595, 0.85 + (Math.sin(t) * 30) / 842);
    if (r - g > 80) red++;
  }
  assert.ok(red > 40, `赤い印が赤く残っていない（${red}/72）`);
  const [pr, pg, pb] = px(b, 0.5, 0.97);
  assert.ok(pr - pb > 10 && pr > 220, `紙の色が残っていない：${pr},${pg},${pb}`);
});

test("ページを画像にする：文字の選択・検索ができなくなり、1 ページ 1 枚の画像になる", async () => {
  const { doc, pages } = await loadSource(join(fixtures, "ja-libreoffice-writer.pdf"));
  const settings = { ...defaultSettings(), compress: { enabled: true, dpi: 150, quality: 0.8, grayscale: false, rasterize: true } };
  const bytes = await buildPdf(pages, new Map([[doc.id, doc]]), new Map(), { settings });
  const pdf = await openPdf(bytes);
  for (let n = 1; n <= pdf.numPages; n++) {
    const tc = await (await pdf.getPage(n)).getTextContent();
    assert.equal(tc.items.filter((i) => "str" in i && i.str.trim()).length, 0, `${n} ページ目に文字が残っている`);
  }
  const lib = await PDFDocument.load(bytes);
  assert.equal(lib.getPageCount(), pages.length);
  // 見た目は元のまま（明るさの差の平均が小さい）
  const a = await renderPage(doc.pdf, 1, 1);
  const b = await renderPage(pdf, 1, 1);
  let diff = 0;
  for (let i = 0; i < a.data.length; i += 4) diff += Math.abs(a.data[i] - b.data[i]);
  assert.ok(diff / (a.data.length / 4) < 8, "見た目が変わった");
});
