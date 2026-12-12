/**
 * 白黒 1 ビットの画像を JBIG2（汎用領域・算術符号）で圧縮する。PDF の /JBIG2Decode で読める（ファイルの頭書きの無い、埋め込みの形）。
 * 文字の多い白黒の画像は、ファクスの方式（G4）より 3〜5 割小さくなることが多い。
 * 符号化は ITU-T T.88 の汎用領域（テンプレート 0・既定の補助画素、典型予測なし）と MQ 算術符号器。
 * 字の形をまとめる（字の辞書）ことはしない：似た字を取り違える危険がなく、元の画素のとおりに戻る（劣化なし）。
 */

/** MQ 符号器の確率の表（T.88 の表 E.1）：Qe・MPS のときの次の状態・LPS のときの次の状態・MPS の反転 */
const QE = [
  [0x5601, 1, 1, 1], [0x3401, 2, 6, 0], [0x1801, 3, 9, 0], [0x0ac1, 4, 12, 0], [0x0521, 5, 29, 0], [0x0221, 38, 33, 0],
  [0x5601, 7, 6, 1], [0x5401, 8, 14, 0], [0x4801, 9, 14, 0], [0x3801, 10, 14, 0], [0x3001, 11, 17, 0], [0x2401, 12, 18, 0],
  [0x1c01, 13, 20, 0], [0x1601, 29, 21, 0], [0x5601, 15, 14, 1], [0x5401, 16, 14, 0], [0x5101, 17, 15, 0], [0x4801, 18, 16, 0],
  [0x3801, 19, 17, 0], [0x3401, 20, 18, 0], [0x3001, 21, 19, 0], [0x2801, 22, 19, 0], [0x2401, 23, 20, 0], [0x2201, 24, 21, 0],
  [0x1c01, 25, 22, 0], [0x1801, 26, 23, 0], [0x1601, 27, 24, 0], [0x1401, 28, 25, 0], [0x1201, 29, 26, 0], [0x1101, 30, 27, 0],
  [0x0ac1, 31, 28, 0], [0x09c1, 32, 29, 0], [0x08a1, 33, 30, 0], [0x0521, 34, 31, 0], [0x0441, 35, 32, 0], [0x02a1, 36, 33, 0],
  [0x0221, 37, 34, 0], [0x0141, 38, 35, 0], [0x0111, 39, 36, 0], [0x0085, 40, 37, 0], [0x0049, 41, 38, 0], [0x0025, 42, 39, 0],
  [0x0015, 43, 40, 0], [0x0009, 44, 41, 0], [0x0005, 45, 42, 0], [0x0001, 45, 43, 0], [0x5601, 46, 46, 0],
];

class MqEncoder {
  private a = 0x8000;
  private c = 0;
  private ct = 12;
  private b = 0;
  /** 出した字の並び。先頭は捨てる予備（BP が最初の字の 1 つ前を指す決まりのため） */
  private out: number[] = [];
  private started = false;
  readonly index: Uint8Array;
  readonly mps: Uint8Array;
  constructor(contexts: number) {
    this.index = new Uint8Array(contexts);
    this.mps = new Uint8Array(contexts);
  }
  private emit() {
    if (this.started) this.out.push(this.b);
    this.started = true;
  }
  private byteout() {
    if (this.b === 0xff) {
      this.emit();
      this.b = this.c >>> 20;
      this.c &= 0xfffff;
      this.ct = 7;
    } else if (this.c < 0x8000000) {
      this.emit();
      this.b = this.c >>> 19;
      this.c &= 0x7ffff;
      this.ct = 8;
    } else {
      this.b++;
      if (this.b === 0xff) {
        this.c &= 0x7ffffff;
        this.emit();
        this.b = this.c >>> 20;
        this.c &= 0xfffff;
        this.ct = 7;
      } else {
        this.emit();
        this.b = this.c >>> 19;
        this.c &= 0x7ffff;
        this.ct = 8;
      }
    }
  }
  private renorm() {
    do {
      this.a = (this.a << 1) & 0xffff;
      this.c = this.c * 2;
      if (--this.ct === 0) this.byteout();
    } while ((this.a & 0x8000) === 0);
  }
  encode(cx: number, d: number) {
    const st = QE[this.index[cx]];
    const qe = st[0];
    if (this.mps[cx] === d) {
      this.a -= qe;
      if ((this.a & 0x8000) === 0) {
        if (this.a < qe) this.a = qe;
        else this.c += qe;
        this.index[cx] = st[1];
        this.renorm();
      } else this.c += qe;
    } else {
      this.a -= qe;
      if (this.a < qe) this.c += qe;
      else this.a = qe;
      if (st[3]) this.mps[cx] ^= 1;
      this.index[cx] = st[2];
      this.renorm();
    }
  }
  finish(): Uint8Array {
    // 残りのビットを確定させる（SETBITS）
    const t = this.c + this.a;
    this.c |= 0xffff;
    if (this.c >= t) this.c -= 0x8000;
    // 符号器のレジスタは 32 ビット：あふれた上の桁は捨てる
    this.c = (this.c * 2 ** this.ct) % 2 ** 32;
    this.byteout();
    this.c = (this.c * 2 ** this.ct) % 2 ** 32;
    this.byteout();
    this.emit();
    // 終わりの印（FF AC）
    if (this.b !== 0xff) this.out.push(0xff);
    this.out.push(0xac);
    return Uint8Array.from(this.out);
  }
}

/** 既定の補助画素（テンプレート 0）：(3,-1) (-3,-1) (2,-2) (-2,-2) */
const AT = [3, -1, -3, -1, 2, -2, -2, -2];

/** 汎用領域の算術符号のデータ。pixels は 1 が黒 */
export function encodeGenericRegion(pixels: Uint8Array, width: number, height: number): Uint8Array {
  const enc = new MqEncoder(1 << 16);
  // 端の外を 0 として読めるよう、上に 2 行・左右に 4 画素ずつ余白を足した写しを作る（毎回の範囲の確かめをなくして速くする）
  const W = width + 8;
  const P = new Uint8Array(W * (height + 2));
  for (let y = 0; y < height; y++) P.set(pixels.subarray(y * width, (y + 1) * width), (y + 2) * W + 4);
  for (let y = 0; y < height; y++) {
    const r0 = (y + 2) * W + 4; // この行
    const r1 = r0 - W; // 1 行上
    const r2 = r1 - W; // 2 行上
    for (let x = 0; x < width; x++) {
      // テンプレート 0 の 16 画素（上の 2 行と、同じ行の左の 4 画素。補助画素は既定の位置）。番号の付け方は符号器と復号器で同じでありさえすればよい
      const cx =
        (P[r2 + x - 1] << 15) |
        (P[r2 + x] << 14) |
        (P[r2 + x + 1] << 13) |
        (P[r2 + x + AT[4]] << 12) |
        (P[r2 + x + AT[6]] << 11) |
        (P[r1 + x - 2] << 10) |
        (P[r1 + x - 1] << 9) |
        (P[r1 + x] << 8) |
        (P[r1 + x + 1] << 7) |
        (P[r1 + x + 2] << 6) |
        (P[r1 + x + AT[0]] << 5) |
        (P[r1 + x + AT[2]] << 4) |
        (P[r0 + x - 4] << 3) |
        (P[r0 + x - 3] << 2) |
        (P[r0 + x - 2] << 1) |
        P[r0 + x - 1];
      enc.encode(cx, P[r0 + x]);
    }
  }
  return enc.finish();
}

const u32 = (v: number) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];

/** 区切り（セグメント）の頭書き：番号・種類・参照なし・ページ 1・データの長さ */
function segment(no: number, type: number, data: number[] | Uint8Array): number[] {
  return [...u32(no), type & 63, 0, 1, ...u32(data.length), ...data];
}

/** PDF の /JBIG2Decode に入れる形（埋め込み）：ページの情報と汎用領域。pixels は 1 が黒 */
export function encodeJbig2(pixels: Uint8Array, width: number, height: number): Uint8Array {
  const page = [...u32(width), ...u32(height), ...u32(0), ...u32(0), 0, 0, 0];
  const data = encodeGenericRegion(pixels, width, height);
  const region = [...u32(width), ...u32(height), ...u32(0), ...u32(0), 0, 0, ...AT.map((v) => v & 255)];
  const head = [...segment(0, 48, page), ...u32(1), 38, 0, 1, ...u32(region.length + data.length), ...region];
  // ページの終わりの区切りは付けない（PDF に埋め込む形では要らず、付けると読めない旨を出すソフトがある）
  const out = new Uint8Array(head.length + data.length);
  out.set(head, 0);
  out.set(data, head.length);
  return out;
}
