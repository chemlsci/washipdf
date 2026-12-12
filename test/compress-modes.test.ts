import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { PDFDocument } from "pdf-lib";
import { defaultSettings } from "@/lib/docOps";
import { createTextEdit } from "@/lib/editModel";
import { buildPdf } from "@/lib/exportPdf";
import { getPageText } from "@/lib/textRuns";
import type { PageItem } from "@/lib/types";
import { fixtures, loadSource, openPdf, renderPage } from "./helpers";

const compressWith = (c: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ ...defaultSettings(), ...extra, compress: { ...defaultSettings().compress, enabled: true, ...c } });

/** 2 つの描画の差：画素ごとの差の平均と、目立つ差のある画素の割合 */
function diff(a: { data: Uint8ClampedArray | Uint8Array }, b: { data: Uint8ClampedArray | Uint8Array }) {
  let sum = 0;
  let big = 0;
  for (let i = 0; i < a.data.length; i += 4) {
    const e = Math.abs(a.data[i] - b.data[i]) + Math.abs(a.data[i + 1] - b.data[i + 1]) + Math.abs(a.data[i + 2] - b.data[i + 2]);
    sum += e;
    if (e > 60) big++;
  }
  const n = a.data.length / 4;
  return { mean: sum / n / 3, big: big / n };
}

async function pdfWithImage(make: (ctx: import("@napi-rs/canvas").SKRSContext2D, w: number, h: number) => void, w: number, h: number, kind: "png" | "jpeg") {
  const { createCanvas } = await import("@napi-rs/canvas");
  const c = createCanvas(w, h);
  make(c.getContext("2d"), w, h);
  const doc = await PDFDocument.create();
  const img = kind === "png" ? await doc.embedPng(c.toBuffer("image/png")) : await doc.embedJpg(c.toBuffer("image/jpeg", 97));
  const page = doc.addPage([400, 300]);
  page.drawImage(img, { x: 20, y: 20, width: 360, height: 260 });
  return doc.save();
}

async function build(bytes: Uint8Array, settings: ReturnType<typeof defaultSettings>, name = "t.pdf") {
  const { writeFileSync, mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "washi-"));
  const p = join(dir, name);
  writeFileSync(p, bytes);
  const { doc, pages } = await loadSource(p);
  return buildPdf(pages, new Map([[doc.id, doc]]), new Map(), { settings });
}

test("見た目を変えない：色数の少ない画像（図・グラフ）は色の一覧にして、画素を 1 つも変えずに小さくする", async () => {
  const src = await pdfWithImage(
    (ctx, w, h) => {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, w, h);
      const colors = ["#2f55d4", "#c2452d", "#15803d", "#f59e0b", "#1c1f26"];
      for (let i = 0; i < 40; i++) {
        ctx.fillStyle = colors[i % colors.length];
        ctx.fillRect(30 + i * 30, h - 40 - ((i * 37) % (h - 80)), 22, 40 + ((i * 37) % (h - 80)));
      }
    },
    1300,
    900,
    "png",
  );
  const base = await build(src, defaultSettings());
  const keep = await build(src, compressWith({ keepImages: true }));
  assert.ok(keep.length < base.length * 0.8, `小さくならない：${base.length} → ${keep.length}`);
  const d = diff(await renderPage(await openPdf(base), 1, 2), await renderPage(await openPdf(keep), 1, 2));
  assert.equal(d.big, 0, "見た目が変わった");
  assert.ok(d.mean < 0.01, `見た目が変わった（${d.mean}）`);
});

test("見た目をほぼ変えない：大きすぎる高品質の写真だけを縮め、見た目の差はごくわずか", async () => {
  const src = await pdfWithImage(
    (ctx, w, h) => {
      for (let y = 0; y < h; y += 4)
        for (let x = 0; x < w; x += 4) {
          ctx.fillStyle = `rgb(${(x * 255) / w},${(y * 255) / h},${128 + 100 * Math.sin((x + y) / 60)})`;
          ctx.fillRect(x, y, 4, 4);
        }
    },
    2400,
    1700,
    "jpeg",
  );
  const base = await build(src, defaultSettings());
  const near = await build(src, compressWith({ near: true }));
  assert.ok(near.length < base.length * 0.7, `小さくならない：${base.length} → ${near.length}`);
  const d = diff(await renderPage(await openPdf(base), 1, 2), await renderPage(await openPdf(near), 1, 2));
  assert.ok(d.mean < 2 && d.big < 0.002, `見た目の差が大きい（平均 ${d.mean.toFixed(2)}、目立つ差 ${(d.big * 100).toFixed(2)}%）`);
});

test("ページを画像にする：書き換えた文字（元のフォントに無い字を含む）も欠けずに画像になる", async () => {
  const { doc, pages } = await loadSource(join(fixtures, "ja-subset-identity.pdf"));
  const { runs } = await getPageText(doc, pages[0]);
  const run = runs.find((r) => r.text.includes("株式会社サンプル商事"));
  assert.ok(run);
  const e = createTextEdit([run], { cover: "#ffffff", fallbackColor: "#000000" });
  e.text = "有限会社テスト工業 御中";
  const item: PageItem = { ...pages[0], objects: [e] };
  const plain = await buildPdf([item], new Map([[doc.id, doc]]), new Map(), { settings: defaultSettings() });
  const raster = await buildPdf([item], new Map([[doc.id, doc]]), new Map(), { settings: compressWith({ rasterize: true, rasterDpi: 200 }) });
  const scale = 2;
  const a = await renderPage(await openPdf(plain), 1, scale);
  const b = await renderPage(await openPdf(raster), 1, scale);
  // 書き換えた行の範囲で、暗い画素（文字）の量がほぼ同じ
  const ink = (img: typeof a) => {
    let n = 0;
    const x0 = Math.floor(e.x * scale);
    const x1 = Math.ceil((e.x + e.w) * scale);
    // 編集の枠は、ページの左上を原点にした座標（下向きが正）
    const top = Math.floor(e.y * scale);
    const bottom = Math.ceil((e.y + e.h) * scale);
    for (let y = Math.max(0, top); y < Math.min(img.height, bottom); y++)
      for (let x = Math.max(0, x0); x < Math.min(img.width, x1); x++) if (img.data[(y * img.width + x) * 4] < 128) n++;
    return n;
  };
  const ia = ink(a);
  const ib = ink(b);
  assert.ok(ia > 50, "書き換えた行に文字が無い（試験の作りの誤り）");
  assert.ok(Math.abs(ia - ib) / ia < 0.25, `画像にした行の文字の量が違う（欠けている）：${ia} → ${ib}`);
});

test("文書のグレースケール化と積層を一緒に使っても、色が残らない", async () => {
  const { createCanvas } = await import("@napi-rs/canvas");
  const w = 1700;
  const h = 2200;
  const c = createCanvas(w, h);
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#f3ecd9";
  ctx.fillRect(0, 0, w, h);
  ctx.font = "48px sans-serif";
  for (let i = 0; i < 30; i++) {
    // 色の付いた文字（赤・青）を多めに混ぜる（積層の、色の付いた文字の層ができるように）
    ctx.fillStyle = i % 3 === 0 ? "#c2452d" : i % 3 === 1 ? "#2f55d4" : "#1c1f26";
    ctx.fillText("Washi PDF layered compression test line", 80, 120 + i * 66);
  }
  const doc = await PDFDocument.create();
  const jpg = await doc.embedJpg(c.toBuffer("image/jpeg", 90));
  doc.addPage([612, 792]).drawImage(jpg, { x: 0, y: 0, width: 612, height: 792 });
  const out = await build(await doc.save(), compressWith({ mrc: true }, { grayscale: true }));
  const img = await renderPage(await openPdf(out), 1, 1);
  let colored = 0;
  for (let i = 0; i < img.data.length; i += 4) if (Math.abs(img.data[i] - img.data[i + 1]) > 12 || Math.abs(img.data[i + 1] - img.data[i + 2]) > 12) colored++;
  assert.ok(colored / (img.data.length / 4) < 0.001, `色が残っている：${((100 * colored) / (img.data.length / 4)).toFixed(2)}%`);
});
