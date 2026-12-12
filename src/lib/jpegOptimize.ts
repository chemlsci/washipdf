/**
 * JPEG を劣化なしで小さくする：画素のデータ（係数）には触れず、符号の表（ハフマン表）だけを、その画像に合わせて作り直す。
 * 多くの JPEG は、どの画像にも使える標準の表で書かれていて、その画像に合った表にすると 5〜15% 小さくなる。
 * 扱うのはベースライン（順次・ハフマン）の JPEG だけ。プログレッシブや算術符号のもの、壊れているものは元のまま返す。
 * 復号した画素は、元の JPEG と 1 画素も変わらない（係数の並びとその値をそのまま書き直すため）。
 */

interface HuffTable {
  /** 符号 → 値の引き方（長さごとの最小・最大の符号と、値の並び） */
  maxcode: Int32Array;
  valptr: Int32Array;
  mincode: Int32Array;
  values: Uint8Array;
}

function buildDecodeTable(counts: Uint8Array, values: Uint8Array): HuffTable {
  const maxcode = new Int32Array(18).fill(-1);
  const valptr = new Int32Array(17);
  const mincode = new Int32Array(17);
  let code = 0;
  let k = 0;
  for (let l = 1; l <= 16; l++) {
    valptr[l] = k;
    mincode[l] = code;
    code += counts[l - 1];
    k += counts[l - 1];
    maxcode[l] = counts[l - 1] ? code - 1 : -1;
    code <<= 1;
  }
  maxcode[17] = 0x7fffffff;
  return { maxcode, valptr, mincode, values };
}

class BitReader {
  private pos: number;
  private acc = 0;
  private n = 0;
  /** 画像データの中で、マーカー（FF のあとに 00 以外）に当たった */
  marker = -1;
  constructor(
    private d: Uint8Array,
    start: number,
  ) {
    this.pos = start;
  }
  get offset() {
    return this.pos;
  }
  private fill() {
    while (this.n <= 24) {
      let b = 0;
      if (this.marker < 0 && this.pos < this.d.length) {
        b = this.d[this.pos];
        if (b === 0xff) {
          const nx = this.d[this.pos + 1];
          if (nx === 0) this.pos += 2;
          else {
            this.marker = nx;
            b = 0;
          }
        } else this.pos++;
      }
      this.acc = (this.acc << 8) | b;
      this.n += 8;
    }
  }
  bits(k: number): number {
    if (!k) return 0;
    this.fill();
    this.n -= k;
    return (this.acc >>> this.n) & ((1 << k) - 1);
  }
  decode(t: HuffTable): number {
    let code = this.bits(1);
    let l = 1;
    while (code > t.maxcode[l]) {
      code = (code << 1) | this.bits(1);
      l++;
      if (l > 16) throw new Error("bad huffman code");
    }
    return t.values[t.valptr[l] + code - t.mincode[l]];
  }
  /** 区切り（リスタートマーカー）の前で、バイトの境目にそろえる */
  reset() {
    this.acc = 0;
    this.n = 0;
  }
  /** 区切り（リスタートマーカー RST0〜7）まで進めて、その次から読む。区切りの前の端数のビットは捨てる */
  skipMarker(): void {
    this.reset();
    this.marker = -1;
    while (this.pos + 1 < this.d.length && !(this.d[this.pos] === 0xff && this.d[this.pos + 1] >= 0xd0 && this.d[this.pos + 1] <= 0xd7)) this.pos++;
    this.pos += 2;
  }
}

class BitWriter {
  private out: number[] = [];
  private acc = 0;
  private n = 0;
  put(code: number, len: number) {
    for (let i = len - 1; i >= 0; i--) {
      this.acc = (this.acc << 1) | ((code >>> i) & 1);
      if (++this.n === 8) this.flushByte();
    }
  }
  private flushByte() {
    this.out.push(this.acc);
    if (this.acc === 0xff) this.out.push(0);
    this.acc = 0;
    this.n = 0;
  }
  /** 残りを 1 で埋めてバイトにそろえる */
  align() {
    if (this.n) {
      const pad = 8 - this.n;
      this.put((1 << pad) - 1, pad);
    }
  }
  raw(...b: number[]) {
    this.out.push(...b);
  }
  bytes() {
    return Uint8Array.from(this.out);
  }
}

/** 出現回数から、長さ 16 ビット以内のハフマン符号の長さを作る（JPEG の規格の付属書 K.2 の手順） */
function optimalTable(freq: Uint32Array): { counts: Uint8Array; values: Uint8Array } {
  const f = Array.from(freq);
  f.push(1); // 符号がすべて 1 になるものを避けるための予約
  const n = f.length;
  const codesize = new Array(n).fill(0);
  const others = new Array(n).fill(-1);
  for (;;) {
    let v1 = -1;
    let v2 = -1;
    for (let i = 0; i < n; i++) if (f[i] && (v1 < 0 || f[i] <= f[v1])) v1 = i;
    for (let i = 0; i < n; i++) if (f[i] && i !== v1 && (v2 < 0 || f[i] <= f[v2])) v2 = i;
    if (v2 < 0) break;
    f[v1] += f[v2];
    f[v2] = 0;
    codesize[v1]++;
    while (others[v1] >= 0) {
      v1 = others[v1];
      codesize[v1]++;
    }
    others[v1] = v2;
    codesize[v2]++;
    while (others[v2] >= 0) {
      v2 = others[v2];
      codesize[v2]++;
    }
  }
  const bits = new Array(33).fill(0);
  for (let i = 0; i < n; i++) if (codesize[i]) bits[codesize[i]]++;
  for (let i = 32; i > 16; i--)
    while (bits[i] > 0) {
      let j = i - 2;
      while (bits[j] === 0) j--;
      bits[i] -= 2;
      bits[i - 1]++;
      bits[j + 1] += 2;
      bits[j]--;
    }
  let i = 16;
  while (bits[i] === 0) i--;
  bits[i]--; // 予約した 1 つを外す
  const values: number[] = [];
  for (let len = 1; len <= 32; len++) for (let s = 0; s < n - 1; s++) if (codesize[s] === len) values.push(s);
  const counts = new Uint8Array(16);
  for (let l = 1; l <= 16; l++) counts[l - 1] = bits[l];
  return { counts, values: Uint8Array.from(values) };
}

function encodeTable(counts: Uint8Array, values: Uint8Array): { code: Uint16Array; size: Uint8Array } {
  const code = new Uint16Array(256);
  const size = new Uint8Array(256);
  let c = 0;
  let k = 0;
  for (let l = 1; l <= 16; l++) {
    for (let i = 0; i < counts[l - 1]; i++) {
      code[values[k]] = c++;
      size[values[k]] = l;
      k++;
    }
    c <<= 1;
  }
  return { code, size };
}

interface Comp {
  id: number;
  h: number;
  v: number;
}

/** 符号の 1 つ（表の番号・値・付け足すビット） */
type Sym = number;

export function optimizeJpeg(src: Uint8Array): Uint8Array {
  try {
    return optimize(src) ?? src;
  } catch {
    return src;
  }
}

function optimize(d: Uint8Array): Uint8Array | null {
  if (d[0] !== 0xff || d[1] !== 0xd8) return null;
  const dc = new Map<number, HuffTable>();
  const ac = new Map<number, HuffTable>();
  let comps: Comp[] = [];
  let width = 0;
  let height = 0;
  let restart = 0;
  let p = 2;
  const keep: Uint8Array[] = []; // 表（DHT）以外の区切りは、そのまま書き戻す
  let sos: { start: number; header: Uint8Array; comps: { c: Comp; td: number; ta: number }[] } | null = null;
  while (p < d.length) {
    if (d[p] !== 0xff) return null;
    const m = d[p + 1];
    if (m === 0xd8 || (m >= 0xd0 && m <= 0xd7) || m === 0x01) {
      p += 2;
      continue;
    }
    const len = (d[p + 2] << 8) | d[p + 3];
    const seg = d.subarray(p, p + 2 + len);
    if (m === 0xc4) {
      let q = p + 4;
      while (q < p + 2 + len) {
        const tc = d[q] >> 4;
        const th = d[q] & 15;
        const counts = d.subarray(q + 1, q + 17);
        let total = 0;
        for (const c of counts) total += c;
        const values = d.subarray(q + 17, q + 17 + total);
        (tc ? ac : dc).set(th, buildDecodeTable(counts, values));
        q += 17 + total;
      }
    } else if (m === 0xc0 || m === 0xc1) {
      height = (d[p + 5] << 8) | d[p + 6];
      width = (d[p + 7] << 8) | d[p + 8];
      const n = d[p + 9];
      comps = [];
      for (let i = 0; i < n; i++) comps.push({ id: d[p + 10 + i * 3], h: d[p + 11 + i * 3] >> 4, v: d[p + 11 + i * 3] & 15 });
      keep.push(seg);
    } else if (m >= 0xc2 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      return null; // プログレッシブ・可逆・算術符号は扱わない
    } else if (m === 0xdd) {
      restart = (d[p + 4] << 8) | d[p + 5];
      keep.push(seg);
    } else if (m === 0xda) {
      const n = d[p + 4];
      const sc: { c: Comp; td: number; ta: number }[] = [];
      for (let i = 0; i < n; i++) {
        const c = comps.find((x) => x.id === d[p + 5 + i * 2]);
        if (!c) return null;
        sc.push({ c, td: d[p + 6 + i * 2] >> 4, ta: d[p + 6 + i * 2] & 15 });
      }
      if (sos) return null; // 走査が 2 つ以上あるものは扱わない
      sos = { start: p + 2 + len, header: seg, comps: sc };
      break;
    } else if (m === 0xd9) break;
    else keep.push(seg);
    p += 2 + len;
  }
  if (!sos || !width || !height || !comps.length) return null;
  const hmax = Math.max(...comps.map((c) => c.h));
  const vmax = Math.max(...comps.map((c) => c.v));
  const interleaved = sos.comps.length > 1;
  // 走査の中の符号を読み、並びを覚える
  const syms: Sym[] = []; // 表の種類（0:DC 1:AC）・表の番号・値・付け足すビット数・付け足すビット
  const extra: number[] = [];
  const freqDc = new Map<number, Uint32Array>();
  const freqAc = new Map<number, Uint32Array>();
  const fq = (m: Map<number, Uint32Array>, k: number) => m.get(k) ?? (m.set(k, new Uint32Array(256)), m.get(k)!);
  const r = new BitReader(d, sos.start);
  const block = (sc: { td: number; ta: number }) => {
    const tdc = dc.get(sc.td);
    const tac = ac.get(sc.ta);
    if (!tdc || !tac) throw new Error("missing table");
    const s = r.decode(tdc);
    const e = r.bits(s);
    syms.push((sc.td << 9) | s);
    extra.push((s << 16) | e);
    fq(freqDc, sc.td)[s]++;
    for (let k = 1; k < 64; ) {
      const rs = r.decode(tac);
      const run = rs >> 4;
      const size = rs & 15;
      const ev = r.bits(size);
      syms.push((1 << 8) | (sc.ta << 9) | rs);
      extra.push((size << 16) | ev);
      fq(freqAc, sc.ta)[rs]++;
      if (!size) {
        if (run === 15) {
          k += 16;
          continue;
        }
        break;
      }
      k += run + 1;
    }
  };
  let mcus: number;
  let perMcu: { sc: { td: number; ta: number }; n: number }[];
  if (interleaved) {
    mcus = Math.ceil(width / (8 * hmax)) * Math.ceil(height / (8 * vmax));
    perMcu = sos.comps.map((sc) => ({ sc, n: sc.c.h * sc.c.v }));
  } else {
    const c = sos.comps[0].c;
    mcus = Math.ceil(Math.ceil((width * c.h) / hmax) / 8) * Math.ceil(Math.ceil((height * c.v) / vmax) / 8);
    perMcu = [{ sc: sos.comps[0], n: 1 }];
  }
  const restartAt: number[] = [];
  for (let i = 0; i < mcus; i++) {
    if (restart && i && i % restart === 0) {
      restartAt.push(syms.length);
      r.skipMarker();
    }
    for (const { sc, n } of perMcu) for (let k = 0; k < n; k++) block(sc);
  }
  // 新しい表を作る
  const newDc = new Map<number, { counts: Uint8Array; values: Uint8Array }>();
  const newAc = new Map<number, { counts: Uint8Array; values: Uint8Array }>();
  for (const [k, f] of freqDc) newDc.set(k, optimalTable(f));
  for (const [k, f] of freqAc) newAc.set(k, optimalTable(f));
  const encDc = new Map([...newDc].map(([k, t]) => [k, encodeTable(t.counts, t.values)]));
  const encAc = new Map([...newAc].map(([k, t]) => [k, encodeTable(t.counts, t.values)]));
  // 書き直す
  const w = new BitWriter();
  let rst = 0;
  let ri = 0;
  for (let i = 0; i < syms.length; i++) {
    if (ri < restartAt.length && restartAt[ri] === i) {
      w.align();
      w.raw(0xff, 0xd0 + (rst++ & 7));
      ri++;
    }
    const sym = syms[i];
    const isAc = (sym >> 8) & 1;
    const table = (sym >> 9) & 15;
    const v = sym & 255;
    const enc = (isAc ? encAc : encDc).get(table)!;
    if (!enc.size[v]) throw new Error("symbol without code");
    w.put(enc.code[v], enc.size[v]);
    const ex = extra[i];
    const n = ex >>> 16;
    if (n) w.put(ex & 0xffff, n);
  }
  w.align();
  const scan = w.bytes();
  // 表の区切り（DHT）を作る
  const dht: number[] = [];
  const pushTable = (tc: number, th: number, t: { counts: Uint8Array; values: Uint8Array }) => {
    dht.push((tc << 4) | th, ...t.counts, ...t.values);
  };
  for (const [k, t] of newDc) pushTable(0, k, t);
  for (const [k, t] of newAc) pushTable(1, k, t);
  const parts: Uint8Array[] = [Uint8Array.of(0xff, 0xd8), ...keep, Uint8Array.of(0xff, 0xc4, ((dht.length + 2) >> 8) & 255, (dht.length + 2) & 255, ...dht), sos.header, scan, Uint8Array.of(0xff, 0xd9)];
  const total = parts.reduce((n, x) => n + x.length, 0);
  if (total >= d.length) return null;
  const out = new Uint8Array(total);
  let o = 0;
  for (const x of parts) {
    out.set(x, o);
    o += x.length;
  }
  return out;
}
