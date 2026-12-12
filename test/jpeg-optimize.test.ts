import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { optimizeJpeg } from "@/lib/jpegOptimize";
import { fixtures } from "./helpers";

async function pixels(bytes: Uint8Array) {
  const { createCanvas, loadImage } = await import("@napi-rs/canvas");
  const img = await loadImage(Buffer.from(bytes));
  const c = createCanvas(img.width, img.height);
  c.getContext("2d").drawImage(img, 0, 0);
  return c.getContext("2d").getImageData(0, 0, img.width, img.height).data;
}

for (const [file, minGain] of [
  ["jpeg-standard-tables.jpg", 0.08],
  ["jpeg-restart.jpg", 0.05],
  ["jpeg-gray.jpg", 0.05],
] as const) {
  test(`JPEG の符号の表の作り直し（${file}）：小さくなり、画素は 1 つも変わらない`, async () => {
    const src = new Uint8Array(readFileSync(join(fixtures, file)));
    const out = optimizeJpeg(src);
    assert.ok(out.length < src.length * (1 - minGain), `小さくならない：${src.length} → ${out.length}`);
    const a = await pixels(src);
    const b = await pixels(out);
    assert.equal(a.length, b.length);
    let diff = 0;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) diff++;
    assert.equal(diff, 0, "画素が変わった");
  });
}

test("JPEG の符号の表の作り直し：プログレッシブや壊れたものは、そのまま返す", () => {
  const prog = new Uint8Array(readFileSync(join(fixtures, "jpeg-progressive.jpg")));
  assert.equal(optimizeJpeg(prog), prog);
  const broken = prog.slice(0, 300);
  assert.equal(optimizeJpeg(broken), broken);
});
