/**
 * 積層の圧縮（MRC：混合ラスター）。スキャンしたページの画像を 3 つの層に分けて重ねる。
 *  1. 文字の層：白黒 1 ビット。高い解像度のまま、ファクスの方式（G4）で小さくする
 *  2. 文字の色：文字がほぼ黒（墨）なら 1 色で塗る。色の付いた文字（赤い印・青いペン）が多ければ、粗い色の画像
 *  3. 背景：文字を消して周りの色で埋め、粗くした JPEG。ほぼ白い紙なら背景の画像は置かない
 * 文字はくっきりしたまま、紙の色や写真もおおよそ残る。DOM に依存しない（画素の計算だけ。JPEG にするのは呼び出し側）。
 */

export interface MrcLayers {
  width: number;
  height: number;
  /** 文字の層（1 画素 1 バイト、1 が文字＝黒）。圧縮のしかた（G4・JBIG2）は呼び出し側が選ぶ */
  bits: Uint8Array;
  /** 文字の色：1 色のとき */
  ink: [number, number, number] | null;
  /** 文字の色：画像のとき（RGBA、粗い解像度） */
  inkImage: { width: number; height: number; rgba: Uint8ClampedArray } | null;
  /** 背景（RGBA、粗い解像度）。ほぼ白一色なら null */
  background: { width: number; height: number; rgba: Uint8ClampedArray } | null;
  /** 文字と判定した画素の割合（診断用） */
  inkRatio: number;
}

const TILE = 32;
const luma = (r: number, g: number, b: number) => 0.299 * r + 0.587 * g + 0.114 * b;

/** 明るさの分布から、白と黒を分けるしきい値（大津の方法） */
function otsu(hist: Uint32Array, total: number): number {
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let wB = 0;
  let sumB = 0;
  let best = 0;
  let th = 128;
  for (let i = 0; i < 256; i++) {
    wB += hist[i];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += i * hist[i];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const v = wB * wF * (mB - mF) * (mB - mF);
    if (v > best) {
      best = v;
      th = i;
    }
  }
  return th;
}

/** 文字の層を作る：区画ごとの明るさの平均・ばらつきから決めたしきい値（Sauvola）を、区画の間でなめらかにつなぐ。
 *  紙全体の白黒の境（大津）より暗いものだけを文字にする（写真の中間の暗さが文字に紛れ込まないように） */
export function inkMask(L: Uint8Array, width: number, height: number): Uint8Array {
  const tw = Math.ceil(width / TILE);
  const th = Math.ceil(height / TILE);
  const thr = new Float32Array(tw * th);
  const hist = new Uint32Array(256);
  for (let i = 0; i < L.length; i++) hist[L[i]]++;
  const global = otsu(hist, L.length);
  for (let ty = 0; ty < th; ty++) {
    for (let tx = 0; tx < tw; tx++) {
      let s = 0;
      let s2 = 0;
      let n = 0;
      // 区画の周り（上下左右に半区画ずつ広げた範囲）で数える（区画の境で急に変わらないように）
      const x0 = Math.max(0, tx * TILE - TILE / 2);
      const x1 = Math.min(width, (tx + 1) * TILE + TILE / 2);
      const y0 = Math.max(0, ty * TILE - TILE / 2);
      const y1 = Math.min(height, (ty + 1) * TILE + TILE / 2);
      for (let y = y0; y < y1; y += 2) for (let x = x0; x < x1; x += 2) {
        const v = L[y * width + x];
        s += v;
        s2 += v * v;
        n++;
      }
      const m = s / n;
      const sd = Math.sqrt(Math.max(0, s2 / n - m * m));
      thr[ty * tw + tx] = Math.min(m * (1 + 0.34 * (sd / 128 - 1)), global + 20);
    }
  }
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const fy = Math.min(th - 1, Math.max(0, (y - TILE / 2) / TILE));
    const y0 = Math.floor(fy);
    const y1 = Math.min(th - 1, y0 + 1);
    const wy = fy - y0;
    for (let x = 0; x < width; x++) {
      const fx = Math.min(tw - 1, Math.max(0, (x - TILE / 2) / TILE));
      const x0 = Math.floor(fx);
      const x1 = Math.min(tw - 1, x0 + 1);
      const wx = fx - x0;
      const t = (thr[y0 * tw + x0] * (1 - wx) + thr[y0 * tw + x1] * wx) * (1 - wy) + (thr[y1 * tw + x0] * (1 - wx) + thr[y1 * tw + x1] * wx) * wy;
      out[y * width + x] = L[y * width + x] < t ? 1 : 0;
    }
  }
  return out;
}

/** 平均の色で縮める（RGBA、take が真の画素だけを数える）。数える画素が無い区画は null の印（透明度 0）にする */
function shrinkAverage(rgba: Uint8ClampedArray, width: number, height: number, f: number, take: (i: number) => boolean) {
  const w = Math.max(1, Math.ceil(width / f));
  const h = Math.max(1, Math.ceil(height / f));
  const out = new Uint8ClampedArray(w * h * 4);
  for (let by = 0; by < h; by++) {
    for (let bx = 0; bx < w; bx++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let n = 0;
      for (let y = by * f; y < Math.min(height, (by + 1) * f); y++) for (let x = bx * f; x < Math.min(width, (bx + 1) * f); x++) {
        const i = y * width + x;
        if (!take(i)) continue;
        r += rgba[i * 4];
        g += rgba[i * 4 + 1];
        b += rgba[i * 4 + 2];
        n++;
      }
      const o = (by * w + bx) * 4;
      if (n) {
        out[o] = r / n;
        out[o + 1] = g / n;
        out[o + 2] = b / n;
        out[o + 3] = 255;
      }
    }
  }
  fillHoles(out, w, h);
  return { width: w, height: h, rgba: out };
}

/** 色の無い区画（透明度 0）を、隣の色で埋める（何回か広げ、残りは全体の平均） */
function fillHoles(px: Uint8ClampedArray, w: number, h: number): void {
  for (let pass = 0; pass < 6; pass++) {
    let empty = 0;
    const next = px.slice();
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      if (px[o + 3]) continue;
      let r = 0;
      let g = 0;
      let b = 0;
      let n = 0;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const xx = x + dx;
        const yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
        const p = (yy * w + xx) * 4;
        if (!px[p + 3]) continue;
        r += px[p];
        g += px[p + 1];
        b += px[p + 2];
        n++;
      }
      if (n) {
        next[o] = r / n;
        next[o + 1] = g / n;
        next[o + 2] = b / n;
        next[o + 3] = 255;
      } else empty++;
    }
    px.set(next);
    if (!empty) return;
  }
  let r = 0;
  let g = 0;
  let b = 0;
  let n = 0;
  for (let o = 0; o < px.length; o += 4) if (px[o + 3]) {
    r += px[o];
    g += px[o + 1];
    b += px[o + 2];
    n++;
  }
  for (let o = 0; o < px.length; o += 4) if (!px[o + 3]) {
    px[o] = n ? r / n : 255;
    px[o + 1] = n ? g / n : 255;
    px[o + 2] = n ? b / n : 255;
    px[o + 3] = 255;
  }
}

/**
 * ページの画像（RGBA）を層に分ける。
 * bgFactor：背景を何分の 1 に縮めるか（300 dpi の画像なら 3 で約 100 dpi）。inkFactor：色の付いた文字の層の縮め方
 */
export function splitLayers(rgba: Uint8ClampedArray, width: number, height: number, { bgFactor = 3, inkFactor = 6 } = {}): MrcLayers {
  const n = width * height;
  const L = new Uint8Array(n);
  for (let i = 0; i < n; i++) L[i] = luma(rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2]);
  const fg = inkMask(L, width, height);
  // 文字の色：色の付いた文字の画素がわずかなら、1 色（文字の画素の明るさの中央くらいの墨色）で塗る
  let inkCount = 0;
  let colored = 0;
  const darkHist = new Uint32Array(256);
  for (let i = 0; i < n; i++) {
    if (!fg[i]) continue;
    inkCount++;
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    if (Math.max(r, g, b) - Math.min(r, g, b) > 48) colored++;
    darkHist[L[i]]++;
  }
  let ink: MrcLayers["ink"] = null;
  let inkImage: MrcLayers["inkImage"] = null;
  if (!inkCount || colored / inkCount < 0.04) {
    // 中央より少し暗い値（にじんだ縁を含むので、そのままの平均だと薄くなる）
    let acc = 0;
    let v = 0;
    for (; v < 256; v++) if ((acc += darkHist[v]) >= inkCount * 0.35) break;
    ink = [v, v, v];
  } else inkImage = shrinkAverage(rgba, width, height, inkFactor, (i) => fg[i] === 1);
  // 背景：文字の画素（とその隣）を除いた平均で縮める。ほぼ白い紙なら置かない
  const near = new Uint8Array(n);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (!fg[y * width + x]) continue;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const xx = x + dx;
      const yy = y + dy;
      if (xx >= 0 && yy >= 0 && xx < width && yy < height) near[yy * width + xx] = 1;
    }
  }
  const bg = shrinkAverage(rgba, width, height, bgFactor, (i) => !near[i]);
  let plain = 0;
  for (let o = 0; o < bg.rgba.length; o += 4) {
    const r = bg.rgba[o];
    const g = bg.rgba[o + 1];
    const b = bg.rgba[o + 2];
    if (luma(r, g, b) > 236 && Math.max(r, g, b) - Math.min(r, g, b) < 18) plain++;
  }
  const background = plain / (bg.rgba.length / 4) > 0.995 ? null : bg;
  return { width, height, bits: fg, ink, inkImage, background, inkRatio: inkCount / n };
}
