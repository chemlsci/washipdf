import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { defaultSettings } from "@/lib/docOps";
import { buildPdf } from "@/lib/exportPdf";
import { grayscaleContent } from "@/lib/grayscale";
import type { MarkupObj, ShapeObj, TextObj } from "@/lib/types";
import { PDFDocument } from "pdf-lib";
import { fixtures, loadSource, openPdf, renderPage, savePng } from "./helpers";

test("色命令の書き換え：rg/RG/k/sc を灰色に、g はそのまま", async () => {
  const doc = await PDFDocument.create();
  const src = "1 0 0 rg 0 0 1 RG 0 1 1 0 k /DeviceRGB cs 0 1 0 sc 0.5 g (x) Tj";
  const out = Buffer.from(grayscaleContent(doc, new TextEncoder().encode(src), undefined)).toString("latin1");
  assert.equal(out, "0.299 g 0.114 G 0.299 g /DeviceRGB cs 0.587 g 0.5 g (x) Tj");
});

test("グレースケール化：赤い図形・色付き文字・画像が灰色になる", async () => {
  const { doc, pages } = await loadSource(join(fixtures, "images.pdf"));
  const rect: ShapeObj = { id: "r", type: "rect", x: 20, y: 150, w: 60, h: 40, fill: "#00a000", stroke: "#0000ff", strokeWidth: 2, opacity: 1 };
  const text: TextObj = { id: "t", type: "text", x: 200, y: 200, w: 150, h: 20, text: "Red text", font: "notosans", fontSize: 16, color: "#ff0000", rotation: 0, align: "left" } as unknown as TextObj;
  const hl: MarkupObj = { id: "h", type: "markup", kind: "highlight", x: 50, y: 250, w: 100, h: 18, color: "#ffe234", opacity: 0.5, contents: "" };
  const settings = { ...defaultSettings(), grayscale: true };
  const bytes = await buildPdf([{ ...pages[0], objects: [rect, text, hl] }], new Map([[doc.id, doc]]), new Map(), { settings });
  const img = await renderPage(await openPdf(bytes), 1, 1);
  await savePng(img, join(fixtures, "..", "..", "dist", ".test", "grayscale.png"));
  let colored = 0;
  let total = 0;
  for (let i = 0; i < img.data.length; i += 4) {
    const r = img.data[i];
    const g = img.data[i + 1];
    const b = img.data[i + 2];
    if (r === 255 && g === 255 && b === 255) continue;
    total++;
    if (Math.abs(r - g) > 6 || Math.abs(g - b) > 6) colored++;
  }
  assert.ok(total > 100, "何も描かれていない");
  assert.ok(colored / total < 0.01, `色の付いた画素が残っている: ${colored}/${total}`);
  // 赤い画像（JPEG）の位置も灰色
  const i = (75 * img.width + 110) * 4;
  assert.ok(Math.abs(img.data[i] - img.data[i + 1]) <= 6 && img.data[i] < 200, `画像が灰色でない: ${img.data[i]},${img.data[i + 1]},${img.data[i + 2]}`);
});

test("グレースケール化：CMYK の JPEG・2 段に圧縮した JPEG・グラデーションも灰色に（明るさは元のまま、ネガにならない）", async () => {
  const src = join(fixtures, "gray-mixed.pdf");
  const { doc, pages } = await loadSource(src);
  const before = await renderPage(doc.pdf, 1, 1);
  const bytes = await buildPdf(pages, new Map([[doc.id, doc]]), new Map(), { settings: { ...defaultSettings(), grayscale: true } });
  const after = await renderPage(await openPdf(bytes), 1, 1);
  await savePng(after, join(fixtures, "..", "..", "dist", ".test", "grayscale-mixed.png"));
  const colored = (img: { data: Uint8ClampedArray | Uint8Array }) => {
    let c = 0;
    for (let i = 0; i < img.data.length; i += 4) if (Math.abs(img.data[i] - img.data[i + 1]) > 12 || Math.abs(img.data[i + 1] - img.data[i + 2]) > 12) c++;
    return c / (img.data.length / 4);
  };
  assert.ok(colored(before) > 0.2, "見本の PDF に色が無い");
  assert.ok(colored(after) < 0.002, `色が残っている: ${(colored(after) * 100).toFixed(2)}%`);
  // 明るさが元と同じ（CMYK の JPEG がネガになっていない）：白い部分・黒い帯・色の帯の明るさを比べる
  const luma = (img: { data: Uint8ClampedArray | Uint8Array; width: number }, x: number, y: number) => {
    const i = (y * img.width + x) * 4;
    return 0.299 * img.data[i] + 0.587 * img.data[i + 1] + 0.114 * img.data[i + 2];
  };
  for (const [x, y, what] of [
    [175, 100, "CMYK の白い部分"],
    [100, 50, "CMYK の黒い帯"],
    [50, 110, "CMYK の赤い帯"],
    [110, 110, "CMYK の緑の帯"],
    [255, 70, "2 段の JPEG"],
    [60, 250, "グラデーションの左"],
    [340, 250, "グラデーションの右"],
  ] as const) {
    const b = luma(before, x, y);
    const a = luma(after, x, y);
    assert.ok(Math.abs(a - b) < 30, `${what}の明るさが変わった：${b.toFixed(0)} → ${a.toFixed(0)}`);
  }
});
