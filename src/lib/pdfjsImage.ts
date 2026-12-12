/**
 * 画像 XObject を、pdf.js が画面に描くとおりの色で取り出す（RGBA）。
 * CMYK の JPEG は、ブラウザーの画像の復号と PDF の表示で色の向きが食い違うことがある（Adobe の印つきのもので、
 * ブラウザーで復号するとネガのようになるのを確認）。アプリの画面と同じ pdf.js に描かせれば、見えているとおりの色になる。
 * 画像だけを置いた 1 ページの PDF を作って描く。透明度（SMask・Mask）の付いた画像は扱わない（白の上に描いた色になってしまう）。
 */
import { PDFDocument, PDFName, PDFObjectCopier, type PDFRef, PDFStream } from "pdf-lib";
import { getCanvasAdapter } from "./canvasAdapter";
import { closePdf, documentOptions, getPdfJs } from "./pdfjs";
import { fitScale } from "./render";

export async function renderImageXObject(doc: PDFDocument, ref: PDFRef, width: number, height: number): Promise<{ width: number; height: number; rgba: Uint8ClampedArray } | null> {
  const src = doc.context.lookup(ref);
  if (!(src instanceof PDFStream)) return null;
  if (src.dict.has(PDFName.of("SMask")) || src.dict.has(PDFName.of("Mask"))) return null;
  const scale = fitScale(width, height, 1);
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const tiny = await PDFDocument.create();
  const copied = PDFObjectCopier.for(doc.context, tiny.context).copy(src);
  const imRef = tiny.context.register(copied);
  const page = tiny.addPage([w, h]);
  const name = page.node.newXObject("Im", imRef);
  page.node.set(PDFName.of("Contents"), tiny.context.register(tiny.context.stream(`q ${w} 0 0 ${h} 0 0 cm /${name.decodeText()} Do Q`)));
  const bytes = await tiny.save({ useObjectStreams: false });
  const pdfjs = await getPdfJs();
  const pdf = await pdfjs.getDocument({ data: bytes, ...documentOptions() }).promise;
  try {
    const p = await pdf.getPage(1);
    const vp = p.getViewport({ scale: 1 });
    const canvas = getCanvasAdapter().create(w, h);
    const ctx = canvas.ctx as CanvasRenderingContext2D;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, w, h);
    await p.render({ canvas: canvas.el as HTMLCanvasElement, canvasContext: ctx, viewport: vp }).promise;
    return { width: w, height: h, rgba: canvas.getPixels() };
  } finally {
    await closePdf(pdf);
  }
}
