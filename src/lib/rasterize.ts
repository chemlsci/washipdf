/**
 * ページをまるごと画像にする（圧縮の選択肢の 1 つ）。見た目は保存する直前のとおり（注釈・入力欄の見た目も含めて）に描き、
 * 1 ページ 1 枚の JPEG に置き換える。文字の選択・検索、リンク、入力欄、注釈はなくなる。しおり（ページへの移動）は残る。
 * 描くのは画面と同じ pdf.js。
 */
import { type PDFDocument, PDFName, PDFRawStream } from "pdf-lib";
import { getCanvasAdapter } from "./canvasAdapter";
import { closePdf, documentOptions, getPdfJs } from "./pdfjs";
import { optimizeJpeg } from "./jpegOptimize";
import { fitScale } from "./render";

export interface RasterizeOptions {
  /** 解像度（dpi） */
  dpi: number;
  /** JPEG 品質 0〜1 */
  quality: number;
  grayscale: boolean;
}

export async function rasterizePages(out: PDFDocument, o: RasterizeOptions, onProgress?: (done: number, total: number) => void): Promise<void> {
  const bytes = await out.save({ useObjectStreams: false });
  const pdfjs = await getPdfJs();
  const pdf = await pdfjs.getDocument({ data: bytes, ...documentOptions() }).promise;
  const adapter = getCanvasAdapter();
  const ctx = out.context;
  try {
    const pages = out.getPages();
    for (let i = 0; i < pages.length; i++) {
      onProgress?.(i + 1, pages.length);
      const p = await pdf.getPage(i + 1);
      // 回転を掛けずに描き、元のページの座標（切り抜きの範囲）に置く。回転の指定（/Rotate）はページに残す
      const vp1 = p.getViewport({ scale: 1, rotation: 0 });
      const scale = fitScale(vp1.width, vp1.height, o.dpi / 72);
      const vp = p.getViewport({ scale, rotation: 0 });
      const w = Math.max(1, Math.round(vp.width));
      const h = Math.max(1, Math.round(vp.height));
      const canvas = adapter.create(w, h);
      const c2d = canvas.ctx as CanvasRenderingContext2D;
      c2d.fillStyle = "#fff";
      c2d.fillRect(0, 0, w, h);
      await p.render({ canvas: canvas.el as HTMLCanvasElement, canvasContext: c2d, viewport: vp }).promise;
      p.cleanup();
      if (o.grayscale) {
        const px = canvas.getPixels();
        for (let k = 0; k < px.length; k += 4) px[k] = px[k + 1] = px[k + 2] = Math.round(0.299 * px[k] + 0.587 * px[k + 1] + 0.114 * px[k + 2]);
        canvas.putPixels(px);
      }
      const jpeg = optimizeJpeg(await canvas.toJpeg(o.quality));
      const im = ctx.register(PDFRawStream.of(ctx.obj({ Type: "XObject", Subtype: "Image", Width: w, Height: h, ColorSpace: "DeviceRGB", BitsPerComponent: 8, Filter: "DCTDecode" }), jpeg));
      const page = pages[i];
      // pdf.js が描く範囲（view）は、切り抜きの範囲（なければ用紙の範囲）
      const [x0, y0, x1, y1] = p.view;
      page.node.set(PDFName.of("Resources"), ctx.obj({ XObject: { P: im } }));
      page.node.set(PDFName.of("Contents"), ctx.register(ctx.flateStream(`q ${num(x1 - x0)} 0 0 ${num(y1 - y0)} ${num(x0)} ${num(y0)} cm /P Do Q`)));
      for (const k of ["Annots", "Group", "Thumb", "B", "StructParents", "Tabs"]) page.node.delete(PDFName.of(k));
    }
  } finally {
    await closePdf(pdf);
  }
  // 入力欄の一覧と、文書の構造（タグ）は、もう指す先がない
  for (const k of ["AcroForm", "StructTreeRoot", "MarkInfo"]) out.catalog.delete(PDFName.of(k));
}

const num = (v: number) => (Math.round(v * 1000) / 1000).toString();
