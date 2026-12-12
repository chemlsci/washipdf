/**
 * 圧縮：ページに直接描かれている画像を、表示サイズに対して必要な解像度まで縮小し JPEG で再エンコードする。
 * 元より小さくならない画像は触らない。対応外の形式（JPX・CCITT・マスク付き等）も触らない。
 */
import { PDFDict, type PDFDocument, PDFName, PDFRawStream, PDFRef, PDFStream } from "pdf-lib";
import { getCanvasAdapter } from "./canvasAdapter";
import { encodeG4 } from "./ccitt";
import { encodeJbig2 } from "./jbig2";
import { tokenizeContent } from "./contentStream";
import { decodeImageXObject, type DecodedImage, isCmykJpeg, toRgba } from "./imageCodec";
import { optimizeJpeg } from "./jpegOptimize";
import { splitLayers } from "./mrc";
import { renderImageXObject } from "./pdfjsImage";
import { pageContentBytes } from "./libDoc";
import { samePath, walkTextOps } from "./textOps";

export interface CompressSettings {
  enabled: boolean;
  /** 表示サイズに対する上限解像度（dpi） */
  dpi: number;
  /** JPEG 品質 0〜1 */
  quality: number;
  grayscale: boolean;
  /** 画像は圧縮しない（見た目が変わらない処理だけを行う） */
  keepImages?: boolean;
  /** 画像を白黒 2 値にする（スキャンした書類向け。写真や色は失われる） */
  bilevel?: boolean;
  /** 小さくならなくても置き換える（グレースケール化で使う） */
  force?: boolean;
  /** スキャンしたページの画像を、文字・文字の色・背景の層に分けて重ねる（積層。文字はくっきり、背景は粗く） */
  mrc?: boolean;
  /** 見た目をほぼ変えずに小さくする（上限 220 dpi・JPEG 品質 88。色数の少ない画像は色の一覧（パレット）にして劣化なしで縮める） */
  near?: boolean;
  /** ページをまるごと画像にする（文字の選択・検索・リンク・入力欄はなくなる）。exportPdf が扱う */
  rasterize?: boolean;
  /** ページを画像にするときの解像度（dpi）と JPEG 品質（画像を縮めるときの指定とは別に持つ） */
  rasterDpi?: number;
  rasterQuality?: number;
}

export const defaultCompress = (): CompressSettings => ({ enabled: false, dpi: 150, quality: 0.8, grayscale: false });

export interface CompressStats {
  images: number;
  recompressed: number;
  skipped: number;
  /** 画像ストリームの合計（バイト）。前後 */
  before: number;
  after: number;
  /** 再圧縮に失敗した画像のエラー（診断用） */
  errors: string[];
  /** 画像以外：1 つにまとめた重複データの数と、圧縮し直したデータの数 */
  merged?: number;
  repacked?: number;
  /** 使っていない字を除いたフォントの数と、それで減った大きさ（バイト） */
  fonts?: number;
  fontSaved?: number;
}

/** 2 値化するときの上限解像度：文字が読める細かさを保つ（JPEG 用の指定より高くする） */
const BILEVEL_DPI = 300;
/** 積層で、文字の層を作る解像度の上限 */
const MRC_DPI = 300;
/** 積層にする画像の大きさの下限（画素）。小さな画像（図・ロゴ）は普通の JPEG のほうが向く */
const MRC_MIN_PIXELS = 600_000;

/** 明るさの分布から、白と黒を分けるしきい値を決める（大津の方法） */
export function otsuThreshold(hist: Uint32Array | number[]): number {
  let total = 0;
  let sum = 0;
  for (let i = 0; i < 256; i++) {
    total += hist[i];
    sum += i * hist[i];
  }
  let wB = 0;
  let sumB = 0;
  let best = -1;
  let lo = 127;
  let hi = 127;
  for (let i = 0; i < 256; i++) {
    wB += hist[i];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += i * hist[i];
    const d = sumB / wB - (sum - sumB) / wF;
    const v = wB * wF * d * d;
    // 同点が続くとき（白と黒の間に何もない画像）は、その真ん中を採る
    if (v > best) {
      best = v;
      lo = hi = i;
    } else if (v === best) hi = i;
  }
  return (lo + hi) >> 1;
}

interface Drawn {
  ref: PDFRef;
  /** 描かれる最大の大きさ（pt） */
  w: number;
  h: number;
}

/** JPEG の標準の量子化表（輝度）。品質の見積もりに使う */
const STD_LUMA = [16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62, 18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99];
const ZIGZAG = [0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63];

/**
 * JPEG の品質（1〜100）を、量子化表から見積もる（標準の表の何倍かを、一般的な品質の決め方に当てはめる）。
 * 表が読めなければ 0（＝圧縮し直さない）
 */
export function jpegQuality(data: Uint8Array): number {
  let i = 2;
  while (i + 4 <= data.length && data[i] === 0xff) {
    const marker = data[i + 1];
    const len = (data[i + 2] << 8) | data[i + 3];
    if (marker === 0xda || len < 2) break;
    if (marker === 0xdb) {
      let p = i + 4;
      const end = i + 2 + len;
      while (p < end) {
        const precision = data[p] >> 4;
        const id = data[p] & 15;
        const size = precision ? 128 : 64;
        if (id === 0 && p + 1 + size <= data.length) {
          let ratio = 0;
          for (let k = 0; k < 64; k++) {
            const v = precision ? (data[p + 1 + k * 2] << 8) | data[p + 2 + k * 2] : data[p + 1 + k];
            ratio += v / STD_LUMA[ZIGZAG[k]];
          }
          const scale = (ratio / 64) * 100;
          return Math.max(1, Math.min(100, Math.round(scale <= 100 ? (200 - scale) / 2 : 5000 / scale)));
        }
        p += 1 + size;
      }
    }
    i += 2 + len;
  }
  return 0;
}

/** 各ページの内容を走査して、画像 XObject ごとの最大表示サイズを集める */
function collectDrawnImages(doc: PDFDocument): Map<string, Drawn> {
  const out = new Map<string, Drawn>();
  for (const page of doc.getPages()) {
    let resources: PDFDict | undefined;
    try {
      resources = page.node.Resources();
    } catch {
      continue;
    }
    let bytes: Uint8Array;
    try {
      bytes = pageContentBytes(doc, page);
    } catch {
      continue;
    }
    const { images, forms } = walkTextOps(doc, bytes, tokenizeContent(bytes), resources);
    for (const im of images) {
      if (im.inline) continue;
      // 画像の名前は、それを描いている内容（ページ、または部品）のリソースで引く。
      // 部品（Form XObject）の中の画像は、その部品のリソースにある（ページのリソースで引くと、見つからないか、別の画像に当たる）
      const res = im.path?.length ? forms.find((f) => samePath(f.path, im.path))?.resources : resources;
      const xobj = res?.lookup(PDFName.of("XObject"));
      const ref = xobj instanceof PDFDict ? xobj.get(PDFName.of(im.name)) : undefined;
      if (!(ref instanceof PDFRef)) continue;
      const w = Math.hypot(im.ctm[0], im.ctm[1]);
      const h = Math.hypot(im.ctm[2], im.ctm[3]);
      const key = ref.toString();
      const cur = out.get(key);
      if (cur) {
        cur.w = Math.max(cur.w, w);
        cur.h = Math.max(cur.h, h);
      } else out.set(key, { ref, w, h });
    }
  }
  return out;
}

/** CMYK の JPEG を、pdf.js が描くとおりの色の RGB にする（失敗したら null で、呼び出し側は触らない） */
async function decodeViaPdfjs(doc: PDFDocument, ref: PDFRef, stream: PDFStream): Promise<DecodedImage | null> {
  const n = (k: string) => {
    const v = stream.dict.lookup(PDFName.of(k));
    return v && "asNumber" in v && typeof v.asNumber === "function" ? (v.asNumber() as number) : 0;
  };
  try {
    const r = await renderImageXObject(doc, ref, n("Width"), n("Height"));
    if (!r) return null;
    const rgb = new Uint8Array(r.width * r.height * 3);
    for (let i = 0, j = 0; i < r.rgba.length; i += 4, j += 3) {
      rgb[j] = r.rgba[i];
      rgb[j + 1] = r.rgba[i + 1];
      rgb[j + 2] = r.rgba[i + 2];
    }
    return { width: r.width, height: r.height, kind: "rgb", data: rgb, smask: null, bytes: stream.getContentsSize() };
  } catch {
    return null;
  }
}

/**
 * 1 枚の画像を積層（文字・文字の色・背景）に置き換える。画像の参照先を、層を重ねて描く部品（Form XObject）に替えるので、
 * その画像を描いているページの内容は書き換えなくてよい（画像も部品も、単位正方形に描かれる）。
 * 文字の割合が極端なもの（写真・白紙）は積層に向かないので、置き換えずに 0 を返す。置き換えたら新しい大きさ（バイト）を返す
 */
async function mrcImage(doc: PDFDocument, ref: PDFRef, img: DecodedImage, w: number, h: number, s: CompressSettings, adapter: ReturnType<typeof getCanvasAdapter>): Promise<number> {
  const ctx = doc.context;
  const scale = Math.min(1, Math.max(1, Math.ceil((w / 72) * MRC_DPI)) / img.width, Math.max(1, Math.ceil((h / 72) * MRC_DPI)) / img.height);
  const W = Math.max(1, Math.round(img.width * scale));
  const H = Math.max(1, Math.round(img.height * scale));
  const canvas = adapter.create(W, H);
  if (img.kind === "jpeg") {
    const bmp = await adapter.decodeJpeg(img.data);
    bmp.drawTo(canvas.ctx, W, H);
    bmp.close?.();
  } else {
    const full = adapter.create(img.width, img.height);
    full.putPixels(toRgba({ kind: img.kind, data: img.data, width: img.width, height: img.height }));
    canvas.drawFrom(full, W, H);
  }
  const px = canvas.getPixels();
  if (s.grayscale)
    for (let i = 0; i < px.length; i += 4) {
      const g = Math.round(0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2]);
      px[i] = px[i + 1] = px[i + 2] = g;
    }
  // 背景は約 100 dpi、色の付いた文字は約 50 dpi に縮める
  const dpiNow = (W / Math.max(1, w)) * 72;
  const layers = splitLayers(px, W, H, { bgFactor: Math.max(1, Math.round(dpiNow / 100)), inkFactor: Math.max(2, Math.round(dpiNow / 50)) });
  if (layers.inkRatio < 0.001 || layers.inkRatio > 0.35) return 0;
  const jpegOf = async (l: { width: number; height: number; rgba: Uint8ClampedArray }, q: number) => {
    const c = adapter.create(l.width, l.height);
    c.putPixels(l.rgba);
    return c.toJpeg(q);
  };
  const xobjects: Record<string, PDFRef> = {};
  let content = "";
  const mask = bilevelStream(layers.bits, W, H);
  let total = mask.data.length;
  const maskRef = ctx.register(PDFRawStream.of(ctx.obj({ Type: "XObject", Subtype: "Image", Width: W, Height: H, ImageMask: true, BitsPerComponent: 1, ...mask.filter }), mask.data));
  if (layers.background) {
    const jpg = await jpegOf(layers.background, Math.min(0.6, s.quality));
    total += jpg.length;
    xobjects.B = ctx.register(PDFRawStream.of(ctx.obj({ Type: "XObject", Subtype: "Image", Width: layers.background.width, Height: layers.background.height, ColorSpace: "DeviceRGB", BitsPerComponent: 8, Filter: "DCTDecode" }), jpg));
    content += "q /B Do Q\n";
  } else {
    // 背景がほぼ白一色なら画像は置かず、白で塗る（元の画像と同じく、下にあるものを隠したままにする）
    content += "q 1 g 0 0 1 1 re f Q\n";
  }
  if (layers.ink) {
    xobjects.M = maskRef;
    content += `q ${layers.ink.map((v) => (v / 255).toFixed(3)).join(" ")} rg /M Do Q\n`;
  } else if (layers.inkImage) {
    const jpg = await jpegOf(layers.inkImage, 0.6);
    total += jpg.length;
    xobjects.F = ctx.register(
      PDFRawStream.of(
        ctx.obj({ Type: "XObject", Subtype: "Image", Width: layers.inkImage.width, Height: layers.inkImage.height, ColorSpace: "DeviceRGB", BitsPerComponent: 8, Filter: "DCTDecode", Mask: maskRef }),
        jpg,
      ),
    );
    content += "q /F Do Q\n";
  }
  if (!s.force && total >= img.bytes * 0.9) return 0;
  const form = ctx.flateStream(content, { Type: "XObject", Subtype: "Form", BBox: [0, 0, 1, 1], Resources: { XObject: xobjects } });
  total += form.getContentsSize();
  const old = ctx.lookup(ref);
  const oldSmask = old instanceof PDFStream ? old.dict.get(PDFName.of("SMask")) : undefined;
  ctx.assign(ref, form);
  if (oldSmask instanceof PDFRef) ctx.delete(oldSmask);
  return total;
}

/**
 * 白黒 1 ビットの画像（1 が黒）を、JBIG2 とファクス方式（G4）の小さいほうで圧縮する。どちらも劣化なし。
 * 返す filter は、画像の辞書にそのまま足す（/Filter と /DecodeParms）
 */
function bilevelStream(bits: Uint8Array, w: number, h: number): { data: Uint8Array; filter: Record<string, unknown> } {
  const g4 = encodeG4(bits, w, h);
  const jb = encodeJbig2(bits, w, h);
  return jb.length < g4.length ? { data: jb, filter: { Filter: "JBIG2Decode" } } : { data: g4, filter: { Filter: "CCITTFaxDecode", DecodeParms: { K: -1, Columns: w, Rows: h } } };
}

/** 見た目をほぼ変えないときの上限解像度と JPEG 品質 */
const NEAR_DPI = 220;
const NEAR_QUALITY = 0.88;

/**
 * 劣化なしの縮め方：色が 256 色以下の画像（図・グラフ・スクリーンショットなど）を、色の一覧（パレット）と番号にする。
 * 画素の色は 1 つも変わらない。元が DeviceRGB／DeviceGray の 8 ビットで、Decode の指定が無いものだけ（色の換算が入らないように）。
 * 小さくなったら置き換えて、新しい大きさ（バイト）を返す。向かなければ 0
 */
function paletteImage(doc: PDFDocument, ref: PDFRef, stream: PDFStream, img: DecodedImage): number {
  if (img.kind === "jpeg") return 0;
  const d = stream.dict;
  const cs = d.lookup(PDFName.of("ColorSpace"));
  const bpc = d.lookup(PDFName.of("BitsPerComponent"));
  if (!(cs === PDFName.of("DeviceRGB") || cs === PDFName.of("DeviceGray"))) return 0;
  if (!(bpc && "asNumber" in bpc && (bpc as { asNumber(): number }).asNumber() === 8)) return 0;
  if (d.has(PDFName.of("Decode")) || d.has(PDFName.of("ImageMask"))) return 0;
  const comps = img.kind === "rgb" ? 3 : 1;
  const n = img.width * img.height;
  const index = new Map<number, number>();
  const ids = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const o = i * comps;
    const key = comps === 3 ? (img.data[o] << 16) | (img.data[o + 1] << 8) | img.data[o + 2] : img.data[o];
    let id = index.get(key);
    if (id === undefined) {
      if (index.size >= 256) return 0;
      id = index.size;
      index.set(key, id);
    }
    ids[i] = id;
  }
  const bits = index.size <= 2 ? 1 : index.size <= 4 ? 2 : index.size <= 16 ? 4 : 8;
  // 元が 8 ビットのグレーで、色数を減らしても小さくならないもの（写真）は、ここで終わる
  const rowBytes = Math.ceil((img.width * bits) / 8);
  const packed = new Uint8Array(rowBytes * img.height);
  for (let y = 0; y < img.height; y++)
    for (let x = 0; x < img.width; x++) {
      const v = ids[y * img.width + x];
      const bit = x * bits;
      packed[y * rowBytes + (bit >> 3)] |= v << (8 - bits - (bit & 7));
    }
  const lookup = new Uint8Array(index.size * comps);
  for (const [key, id] of index) {
    if (comps === 3) {
      lookup[id * 3] = key >> 16;
      lookup[id * 3 + 1] = (key >> 8) & 255;
      lookup[id * 3 + 2] = key & 255;
    } else lookup[id] = key;
  }
  const ctx = doc.context;
  const dict = d.clone(ctx);
  for (const k of ["Filter", "DecodeParms", "DP", "Length", "ColorSpace", "BitsPerComponent"]) dict.delete(PDFName.of(k));
  const body = ctx.flateStream(packed, {});
  const lookupStream = ctx.flateStream(lookup, {});
  const total = body.getContentsSize() + lookupStream.getContentsSize();
  if (total >= stream.getContentsSize() * 0.95) return 0;
  const lookupRef = ctx.register(lookupStream);
  dict.set(PDFName.of("ColorSpace"), ctx.obj([PDFName.of("Indexed"), PDFName.of(comps === 3 ? "DeviceRGB" : "DeviceGray"), index.size - 1, lookupRef]));
  dict.set(PDFName.of("BitsPerComponent"), ctx.obj(bits));
  dict.set(PDFName.of("Filter"), PDFName.of("FlateDecode"));
  ctx.assign(ref, PDFRawStream.of(dict, body.getContents()));
  return total;
}

export async function compressImages(doc: PDFDocument, settings: CompressSettings, onProgress?: (done: number, total: number) => void): Promise<CompressStats> {
  const stats: CompressStats = { images: 0, recompressed: 0, skipped: 0, before: 0, after: 0, errors: [] };
  // 見た目をほぼ変えないときは、解像度と品質を決まった値にする
  const s: CompressSettings = settings.near ? { ...settings, dpi: NEAR_DPI, quality: NEAR_QUALITY } : settings;
  const drawn = collectDrawnImages(doc);
  const adapter = getCanvasAdapter();
  const ctx = doc.context;
  let done = 0;
  for (const { ref, w, h } of drawn.values()) {
    onProgress?.(++done, drawn.size);
    const stream = ctx.lookup(ref);
    if (!(stream instanceof PDFStream)) continue;
    stats.images++;
    let img = decodeImageXObject(doc, stream);
    if (!img && !s.keepImages && isCmykJpeg(doc, stream)) img = await decodeViaPdfjs(doc, ref, stream);
    if (!img) {
      stats.skipped++;
      continue;
    }
    stats.before += img.bytes;
    // 劣化なしの縮め方（色の一覧にする）は、見た目を変えないときと、見た目をほぼ変えないときに先に試す
    if ((s.keepImages || s.near) && !s.grayscale) {
      const pal = paletteImage(doc, ref, stream, img);
      if (pal) {
        stats.after += pal;
        stats.recompressed++;
        continue;
      }
    }
    if (s.keepImages) {
      stats.after += img.bytes;
      stats.skipped++;
      continue;
    }
    // 表示サイズ × dpi が必要な画素数。それより大きければ縮小する
    const dpi = s.bilevel ? BILEVEL_DPI : s.dpi;
    const targetW = Math.max(1, Math.ceil((w / 72) * dpi));
    const targetH = Math.max(1, Math.ceil((h / 72) * dpi));
    const scale = Math.min(1, targetW / img.width, targetH / img.height);
    if (s.mrc && !s.bilevel && !img.smask && img.width * img.height >= MRC_MIN_PIXELS) {
      const done = await mrcImage(doc, ref, img, w, h, s, adapter);
      if (done) {
        stats.after += done;
        stats.recompressed++;
        continue;
      }
    }
    if (s.bilevel) {
      // 白黒 2 値：透明度のある画像は対象外（下が透けて見える部分の扱いが変わってしまう）
      if (img.smask) {
        stats.after += img.bytes;
        stats.skipped++;
        continue;
      }
      try {
        const newW = Math.max(1, Math.round(img.width * scale));
        const newH = Math.max(1, Math.round(img.height * scale));
        const canvas = adapter.create(newW, newH);
        if (img.kind === "jpeg") {
          const bmp = await adapter.decodeJpeg(img.data);
          bmp.drawTo(canvas.ctx, newW, newH);
          bmp.close?.();
        } else {
          const full = adapter.create(img.width, img.height);
          full.putPixels(toRgba({ kind: img.kind, data: img.data, width: img.width, height: img.height }));
          canvas.drawFrom(full, newW, newH);
        }
        const px = canvas.getPixels();
        const luma = new Uint8Array(newW * newH);
        const hist = new Uint32Array(256);
        for (let i = 0; i < luma.length; i++) hist[(luma[i] = Math.round(0.299 * px[i * 4] + 0.587 * px[i * 4 + 1] + 0.114 * px[i * 4 + 2]))]++;
        const th = otsuThreshold(hist);
        for (let i = 0; i < luma.length; i++) luma[i] = luma[i] <= th ? 1 : 0;
        // JBIG2・ファクス方式（G4）・1 画素 1 ビットの汎用圧縮のうち、いちばん小さいものを採る（網点や雑音の多い画像は汎用圧縮が小さいことがある）
        const bi = bilevelStream(luma, newW, newH);
        const rowBytes = (newW + 7) >> 3;
        const packed = new Uint8Array(rowBytes * newH).fill(0xff);
        for (let y = 0; y < newH; y++) for (let x = 0; x < newW; x++) if (luma[y * newW + x]) packed[y * rowBytes + (x >> 3)] &= ~(0x80 >> (x & 7));
        const base = { Type: "XObject", Subtype: "Image", Width: newW, Height: newH, ColorSpace: "DeviceGray", BitsPerComponent: 1 };
        const flate = ctx.flateStream(packed, base);
        const useBi = bi.data.length < flate.getContentsSize();
        const total = useBi ? bi.data.length : flate.getContentsSize();
        if (!s.force && total >= img.bytes) {
          stats.after += img.bytes;
          stats.skipped++;
          continue;
        }
        ctx.assign(ref, useBi ? PDFRawStream.of(ctx.obj({ ...base, ...bi.filter }), bi.data) : flate);
        stats.after += total;
        stats.recompressed++;
      } catch (e) {
        stats.errors.push(e instanceof Error ? e.message : String(e));
        stats.after += img.bytes;
        stats.skipped++;
      }
      continue;
    }
    // すでに必要な解像度以下の JPEG：品質が指定より十分に高いもの（高品質で保存された写真など）だけ、指定の品質で圧縮し直す。
    // そうでないものは触らない（圧縮し直しても小さくならず、画質だけが落ちる）
    if (scale >= 1 && img.kind === "jpeg" && !s.grayscale && jpegQuality(img.data) < s.quality * 100 + 9) {
      stats.after += img.bytes;
      stats.skipped++;
      continue;
    }
    // 解像度を変えない圧縮のやり直しは、1 割以上小さくなるときだけ採る
    // 見た目をほぼ変えないときは、1.5 割以上小さくなるときだけ置き換える（わずかな得のために画質を落とさない）
    const needGain = s.near ? 0.85 : scale >= 1 && img.kind === "jpeg" && !s.grayscale ? 0.9 : 1;
    const newW = Math.max(1, Math.round(img.width * scale));
    const newH = Math.max(1, Math.round(img.height * scale));
    try {
      const canvas = adapter.create(newW, newH);
      if (img.kind === "jpeg") {
        const bmp = await adapter.decodeJpeg(img.data);
        bmp.drawTo(canvas.ctx, newW, newH);
        bmp.close?.();
      } else {
        const full = adapter.create(img.width, img.height);
        full.putPixels(toRgba({ kind: img.kind, data: img.data, width: img.width, height: img.height }));
        canvas.drawFrom(full, newW, newH);
      }
      if (s.grayscale) {
        const px = canvas.getPixels();
        for (let i = 0; i < px.length; i += 4) {
          const g = Math.round(0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2]);
          px[i] = px[i + 1] = px[i + 2] = g;
        }
        canvas.putPixels(px);
      }
      const jpeg = await canvas.toJpeg(s.quality);
      let smaskRef: PDFRef | null = null;
      let smaskBytes = 0;
      let smaskData: Uint8Array | null = null;
      if (img.smask) {
        const full = adapter.create(img.smask.width, img.smask.height);
        full.putPixels(toRgba({ kind: "gray", data: img.smask.data, width: img.smask.width, height: img.smask.height }));
        const small = adapter.create(newW, newH);
        small.drawFrom(full, newW, newH);
        const px = small.getPixels();
        smaskData = new Uint8Array(newW * newH);
        for (let i = 0; i < smaskData.length; i++) smaskData[i] = px[i * 4];
      }
      let total = jpeg.length;
      let smaskStream: PDFStream | null = null;
      if (smaskData) {
        smaskStream = ctx.flateStream(smaskData, { Type: "XObject", Subtype: "Image", Width: newW, Height: newH, ColorSpace: "DeviceGray", BitsPerComponent: 8 });
        smaskBytes = smaskStream.getContentsSize();
        total += smaskBytes;
      }
      // グレースケールにする指定のときは、小さくならなくても色のある画像は置き換える（色が残らないように）
      const mustGray = s.grayscale && img.kind !== "gray";
      if (!s.force && !mustGray && total >= img.bytes * needGain) {
        stats.after += img.bytes;
        stats.skipped++;
        continue;
      }
      const oldSmask = stream.dict.get(PDFName.of("SMask"));
      if (smaskStream) smaskRef = ctx.register(smaskStream);
      const dict = ctx.obj({
        Type: "XObject",
        Subtype: "Image",
        Width: newW,
        Height: newH,
        ColorSpace: "DeviceRGB",
        BitsPerComponent: 8,
        Filter: "DCTDecode",
        ...(smaskRef ? { SMask: smaskRef } : {}),
      });
      ctx.assign(ref, PDFRawStream.of(dict, jpeg));
      // 古い SMask は参照されなくなるので消す（pdf-lib は未参照でも書き出してしまうため）
      if (oldSmask instanceof PDFRef) ctx.delete(oldSmask);
      stats.after += total;
      stats.recompressed++;
    } catch (e) {
      stats.errors.push(e instanceof Error ? e.message : String(e));
      stats.after += img.bytes;
      stats.skipped++;
    }
  }
  // 仕上げ：JPEG の符号の表を、画像ごとに作り直す（劣化なし。元からある JPEG にも、作り直した JPEG にも）
  const saved = optimizeJpegStreams(doc);
  stats.after = Math.max(0, stats.after - saved);
  return stats;
}

/** 文書の中の JPEG（DCTDecode だけで圧縮した画像）の符号の表を作り直す。画素は変わらない。減った大きさ（バイト）を返す */
export function optimizeJpegStreams(doc: PDFDocument): number {
  let saved = 0;
  for (const [ref, obj] of doc.context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFRawStream)) continue;
    const d = obj.dict;
    if (d.lookup(PDFName.of("Subtype")) !== PDFName.of("Image") || d.lookup(PDFName.of("Filter")) !== PDFName.of("DCTDecode")) continue;
    const out = optimizeJpeg(obj.contents);
    if (out.length >= obj.contents.length) continue;
    saved += obj.contents.length - out.length;
    const dict = d.clone(doc.context);
    dict.delete(PDFName.of("Length"));
    doc.context.assign(ref, PDFRawStream.of(dict, out));
  }
  return saved;
}

