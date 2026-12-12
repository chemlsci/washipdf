/**
 * グレースケール化：ページ内容の色命令（rg/RG/k/K/sc/scn/SC/SCN）を灰色に書き換え、
 * Form XObject の中身にも再帰し、注釈の色と画像（compress の灰色化）も変える。
 * パターン・シェーディング・特色（Separation）はそのまま。
 */
import { PDFArray, PDFDict, type PDFDocument, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFStream, decodePDFRawStream } from "pdf-lib";
import { compressImages } from "./compress";
import { fmt, type Operand, spliceContent, tokenizeContent } from "./contentStream";
import { pageContentBytes } from "./libDoc";
import { colorFromOperands, colorSpaceKind } from "./textOps";

const luminance = (rgb: [number, number, number]) => Math.max(0, Math.min(1, (0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]) / 255));

/** 1 本のコンテンツストリームの色命令を灰色に書き換える */
export function grayscaleContent(doc: PDFDocument, bytes: Uint8Array, resources: PDFDict | undefined): Uint8Array {
  const ops = tokenizeContent(bytes);
  const splices: { start: number; end: number; text: string }[] = [];
  let fillCs = "DeviceGray";
  let strokeCs = "DeviceGray";
  const stack: [string, string][] = [];
  const gray = (cs: string, a: Operand[], stroke: boolean): string | null => {
    if (cs === "Pattern") return null;
    const kind = colorSpaceKind(doc, resources, cs);
    if (kind === "DeviceGray" || kind === "CalGray" || (kind === "ICC" && a.length === 1)) return null;
    if (kind === "Separation" || kind === "DeviceN" || kind === "Indexed") return null;
    const rgb = colorFromOperands(kind, a);
    if (!rgb) return null;
    return `${fmt(luminance(rgb))} ${stroke ? "G" : "g"}`;
  };
  for (const op of ops) {
    const a = op.operands;
    let rep: string | null = null;
    switch (op.op) {
      case "q":
        stack.push([fillCs, strokeCs]);
        break;
      case "Q":
        [fillCs, strokeCs] = stack.pop() ?? ["DeviceGray", "DeviceGray"];
        break;
      case "cs":
        fillCs = a[0]?.kind === "name" ? a[0].value : "DeviceGray";
        break;
      case "CS":
        strokeCs = a[0]?.kind === "name" ? a[0].value : "DeviceGray";
        break;
      case "rg":
        fillCs = "DeviceRGB";
        rep = gray("DeviceRGB", a, false);
        break;
      case "RG":
        strokeCs = "DeviceRGB";
        rep = gray("DeviceRGB", a, true);
        break;
      case "k":
        fillCs = "DeviceCMYK";
        rep = gray("DeviceCMYK", a, false);
        break;
      case "K":
        strokeCs = "DeviceCMYK";
        rep = gray("DeviceCMYK", a, true);
        break;
      case "sc":
      case "scn":
        rep = gray(fillCs, a, false);
        break;
      case "SC":
      case "SCN":
        rep = gray(strokeCs, a, true);
        break;
    }
    if (rep !== null) splices.push({ start: op.start, end: op.end, text: rep });
  }
  return splices.length ? spliceContent(bytes, splices) : bytes;
}

function grayscaleXObjects(doc: PDFDocument, resources: PDFDict | undefined, seen: Set<string>, depth: number): void {
  if (!resources || depth > 8) return;
  const xobj = resources.lookup(PDFName.of("XObject"));
  if (!(xobj instanceof PDFDict)) return;
  for (const [, v] of xobj.entries()) {
    const key = v instanceof PDFRef ? v.toString() : null;
    if (key) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
    const s = doc.context.lookup(v);
    if (!(s instanceof PDFRawStream) || s.dict.lookup(PDFName.of("Subtype")) !== PDFName.of("Form")) continue;
    let bytes: Uint8Array;
    try {
      bytes = decodePDFRawStream(s).decode();
    } catch {
      continue;
    }
    const res = s.dict.lookup(PDFName.of("Resources"));
    const next = grayscaleContent(doc, bytes, res instanceof PDFDict ? res : undefined);
    if (next !== bytes) {
      const dict = s.dict.clone(doc.context);
      dict.delete(PDFName.of("Filter"));
      dict.delete(PDFName.of("DecodeParms"));
      dict.delete(PDFName.of("Length"));
      const replaced = doc.context.flateStream(next, {});
      for (const [k, val] of dict.entries()) if (!replaced.dict.has(k)) replaced.dict.set(k, val);
      if (v instanceof PDFRef) doc.context.assign(v, replaced);
    }
    grayscaleXObjects(doc, res instanceof PDFDict ? res : undefined, seen, depth + 1);
  }
}

/** 外観ストリーム（Form XObject）の中身を灰色にする */
function grayscaleAppearance(doc: PDFDocument, ref: unknown, seen: Set<string>): void {
  const key = ref instanceof PDFRef ? ref.toString() : null;
  if (key && seen.has(key)) return;
  if (key) seen.add(key);
  const s = doc.context.lookup(ref as PDFRef);
  if (s instanceof PDFDict && !(s instanceof PDFStream)) {
    for (const [, v] of s.entries()) grayscaleAppearance(doc, v, seen);
    return;
  }
  if (!(s instanceof PDFStream)) return;
  let bytes: Uint8Array | null;
  try {
    bytes = s instanceof PDFRawStream ? decodePDFRawStream(s).decode() : ((s as { getUnencodedContents?: () => Uint8Array }).getUnencodedContents?.call(s) ?? null);
  } catch {
    return;
  }
  if (!bytes) return;
  const res = s.dict.lookup(PDFName.of("Resources"));
  const next = grayscaleContent(doc, bytes, res instanceof PDFDict ? res : undefined);
  if (next !== bytes && ref instanceof PDFRef) {
    const replaced = doc.context.flateStream(next, {});
    for (const [k, val] of s.dict.entries()) if (!replaced.dict.has(k) && k !== PDFName.of("Filter") && k !== PDFName.of("DecodeParms") && k !== PDFName.of("Length")) replaced.dict.set(k, val);
    doc.context.assign(ref, replaced);
  }
  grayscaleXObjects(doc, res instanceof PDFDict ? res : undefined, seen, 1);
}

/** 注釈の色（/C /IC）と外観を灰色にする */
function grayscaleAnnots(doc: PDFDocument, page: import("pdf-lib").PDFPage, seen: Set<string>): void {
  const annots = page.node.Annots();
  if (!(annots instanceof PDFArray)) return;
  for (const r of annots.asArray()) {
    const d = doc.context.lookup(r);
    if (!(d instanceof PDFDict)) continue;
    const ap = d.lookup(PDFName.of("AP"));
    if (ap instanceof PDFDict) for (const [, v] of ap.entries()) grayscaleAppearance(doc, v, seen);
    for (const key of ["C", "IC"]) {
      const arr = d.lookup(PDFName.of(key));
      if (!(arr instanceof PDFArray)) continue;
      const nums = arr.asArray().map((x) => (x instanceof PDFNumber ? x.asNumber() : 0));
      let l: number | null = null;
      if (nums.length === 3) l = luminance([nums[0] * 255, nums[1] * 255, nums[2] * 255]);
      else if (nums.length === 4) l = luminance([(1 - nums[0]) * (1 - nums[3]) * 255, (1 - nums[1]) * (1 - nums[3]) * 255, (1 - nums[2]) * (1 - nums[3]) * 255]);
      if (l !== null) d.set(PDFName.of(key), doc.context.obj([l]));
    }
  }
}

/** 文書全体を灰色にする（保存時に呼ぶ） */
export async function grayscaleDocument(doc: PDFDocument): Promise<void> {
  const seen = new Set<string>();
  for (const page of doc.getPages()) {
    let resources: PDFDict | undefined;
    try {
      resources = page.node.Resources();
    } catch {
      resources = undefined;
    }
    let bytes: Uint8Array;
    try {
      bytes = pageContentBytes(doc, page);
    } catch {
      continue;
    }
    const next = grayscaleContent(doc, bytes, resources);
    if (next !== bytes) page.node.set(PDFName.of("Contents"), doc.context.register(doc.context.flateStream(next)));
    grayscaleXObjects(doc, resources, seen, 0);
    grayscaleAnnots(doc, page, seen);
  }
  // 画像：縮小せずに灰色の JPEG へ（対応外の形式はそのまま）
  await compressImages(doc, { enabled: true, dpi: 100000, quality: 0.92, grayscale: true, force: true });
  // 残った色（CMYK の JPEG・グラデーション・特色・パレットの画像など）：データは作り直さず、色空間を「灰色への換算」に替える
  grayscaleColorSpaces(doc);
}

/**
 * 色空間を、同じ数の値を受け取って灰色に換算する色空間（DeviceN＋計算式の関数）に替える。
 * 画像のデータやグラデーションの定義はそのままで、表示するソフトが値を読んだあとに灰色に直す。
 * JPEG を作り直さないので、CMYK の JPEG で起きる色の反転（復号のしかたの違い）も起きない。
 * 色の名前は印刷の版の名前（Cyan など）と重ならないものにする（印刷機が版として扱わず、必ず換算を使うように）。
 */
const GRAY_FN: Record<3 | 4, string> = {
  3: "{ 0.114 mul exch 0.587 mul add exch 0.299 mul add }",
  4: "{ 4 1 roll 0.11 mul exch 0.59 mul add exch 0.3 mul add add 1 exch sub dup 0 lt { pop 0 } if }",
};

export function grayscaleColorSpaces(doc: PDFDocument): number {
  const ctx = doc.context;
  const wrappers = new Map<3 | 4, PDFArray>();
  const wrapper = (n: 3 | 4): PDFArray => {
    let w = wrappers.get(n);
    if (!w) {
      const fn = ctx.stream(GRAY_FN[n], { FunctionType: 4, Domain: Array(n).fill([0, 1]).flat(), Range: [0, 1] });
      const names = ["WashiGrayA", "WashiGrayB", "WashiGrayC", "WashiGrayD"].slice(0, n).map((x) => PDFName.of(x));
      w = ctx.obj([PDFName.of("DeviceN"), ctx.obj(names), PDFName.of("DeviceGray"), ctx.register(fn)]) as PDFArray;
      wrappers.set(n, w);
    }
    return w;
  };
  /** 色の値の数（RGB 系なら 3、CMYK 系なら 4）。灰色や対応外なら null */
  const comps = (cs: unknown): 3 | 4 | null => {
    const o = ctx.lookup(cs as PDFRef);
    if (o instanceof PDFName) {
      const n = o.decodeText();
      return n === "DeviceRGB" ? 3 : n === "DeviceCMYK" ? 4 : null;
    }
    if (o instanceof PDFArray && o.size()) {
      const fam = ctx.lookup(o.get(0));
      const name = fam instanceof PDFName ? fam.decodeText() : "";
      if (name === "CalRGB") return 3;
      if (name === "ICCBased") {
        const icc = ctx.lookup(o.get(1));
        const n = icc instanceof PDFStream ? icc.dict.lookup(PDFName.of("N")) : undefined;
        const v = n instanceof PDFNumber ? n.asNumber() : 0;
        return v === 3 ? 3 : v === 4 ? 4 : null;
      }
    }
    return null;
  };
  /** 色空間を灰色に換算するものに替えた値。替えなくてよければ null */
  const convert = (cs: unknown): unknown | null => {
    const n = comps(cs);
    if (n) return wrapper(n);
    const o = ctx.lookup(cs as PDFRef);
    if (!(o instanceof PDFArray) || o.size() < 2) return null;
    const fam = ctx.lookup(o.get(0));
    const name = fam instanceof PDFName ? fam.decodeText() : "";
    // パレット（Indexed）は元の色空間を、特色（Separation・DeviceN）は代わりの色空間を替える
    const at = name === "Indexed" ? 1 : name === "Separation" || name === "DeviceN" ? 2 : -1;
    if (at < 0 || o.size() <= at) return null;
    if (o.get(at) === wrappers.get(3) || o.get(at) === wrappers.get(4)) return null;
    const inner = comps(o.get(at));
    if (!inner) return null;
    const arr = o.asArray().slice();
    arr[at] = wrapper(inner);
    return ctx.obj(arr);
  };
  let changed = 0;
  const setCs = (dict: PDFDict, key: string) => {
    const v = dict.get(PDFName.of(key));
    if (!v) return;
    const next = convert(v);
    if (next === null) return;
    dict.set(PDFName.of(key), next as PDFArray);
    changed++;
  };
  for (const [, obj] of ctx.enumerateIndirectObjects()) {
    const dict = obj instanceof PDFStream ? obj.dict : obj instanceof PDFDict ? obj : null;
    if (!dict) continue;
    const subtype = dict.lookup(PDFName.of("Subtype"));
    const isImage = subtype === PDFName.of("Image");
    const isShading = dict.has(PDFName.of("ShadingType"));
    // 画像は、JPEG・JPEG 2000 には使わない（表示するソフトによって、換算の前の値の向きが違い、写真が消えたり反転したりする。
    // CMYK の JPEG は compressImages が pdf.js で描いたとおりの灰色に作り直す）
    const filter = isImage ? String(dict.lookup(PDFName.of("Filter")) ?? "") : "";
    const codecImage = /DCT|JPX/.test(filter);
    if ((isImage && !dict.lookup(PDFName.of("ImageMask")) && !codecImage) || isShading) setCs(dict, "ColorSpace");
    if (isImage && !codecImage) setCs(dict, "CS");
    // 名前の付いた色空間（リソースの /ColorSpace）：特色やパレットを換算に
    const res = dict.lookup(PDFName.of("ColorSpace"));
    if (!isImage && !isShading && res instanceof PDFDict) for (const [k] of res.entries()) setCs(res, k.decodeText());
    // ページ・部品のリソースに直に書かれたグラデーション（/Shading）とパターンの中のグラデーション
    const sh = dict.lookup(PDFName.of("Shading"));
    if (sh instanceof PDFDict) {
      for (const [, v] of sh.entries()) {
        const s = ctx.lookup(v);
        const d = s instanceof PDFStream ? s.dict : s instanceof PDFDict ? s : null;
        if (d && v instanceof PDFDict) setCs(d, "ColorSpace");
      }
      if (sh.has(PDFName.of("ShadingType"))) setCs(sh, "ColorSpace");
    }
  }
  return changed;
}

export { PDFStream };
