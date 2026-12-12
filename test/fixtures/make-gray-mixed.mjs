//   node test/fixtures/make-gray-mixed.mjs <cmyk.jpg> <rgb.jpg> test/fixtures/gray-mixed.pdf（JPEG は架空の色の帯）
// 架空の試験用 PDF：CMYK の JPEG（Adobe の印つき）・2 段に圧縮した RGB の JPEG・グラデーションを置く
import { PDFDocument, PDFName, PDFRawStream, StandardFonts } from "pdf-lib";
import { readFileSync, writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
const [cmykPath, rgbPath, out] = process.argv.slice(2);
const doc = await PDFDocument.create();
const page = doc.addPage([400, 300]);
const ctx = doc.context;
const cmyk = readFileSync(cmykPath);
const im1 = ctx.register(PDFRawStream.of(ctx.obj({ Type: "XObject", Subtype: "Image", Width: 180, Height: 120, ColorSpace: "DeviceCMYK", BitsPerComponent: 8, Filter: "DCTDecode" }), cmyk));
const rgb = readFileSync(rgbPath);
const a85 = Buffer.from(ascii85(rgb) + "~>", "latin1");
const im2 = ctx.register(PDFRawStream.of(ctx.obj({ Type: "XObject", Subtype: "Image", Width: 90, Height: 60, ColorSpace: "DeviceRGB", BitsPerComponent: 8, Filter: ["ASCII85Decode", "DCTDecode"] }), a85));
const fn = ctx.obj({ FunctionType: 2, Domain: [0, 1], C0: [1, 0, 0], C1: [0, 0, 1], N: 1 });
const sh = ctx.obj({ ShadingType: 2, ColorSpace: "DeviceRGB", Coords: [20, 0, 380, 0], Function: fn });
const n1 = page.node.newXObject("Im", im1);
const n2 = page.node.newXObject("Im", im2);
const res = page.node.Resources();
res.set(PDFName.of("Shading"), ctx.obj({ Sh1: ctx.register(sh) }));
const content = `q 180 0 0 120 20 160 cm /${n1.decodeText()} Do Q q 90 0 0 60 240 200 cm /${n2.decodeText()} Do Q q 20 20 360 100 re W n /Sh1 sh Q`;
// 見出しの 1 行（文字を書き換えられる試験用 PDF の一覧に入るため）
const font = await doc.embedFont(StandardFonts.Helvetica);
const fname = page.node.newFontDictionary("F", font.ref);
page.node.set(PDFName.of("Contents"), ctx.register(ctx.flateStream(`${content} BT /${fname.decodeText()} 14 Tf 240 150 Td (Grayscale test) Tj ET`)));
writeFileSync(out, await doc.save());
function ascii85(buf) {
  let s = "";
  for (let i = 0; i < buf.length; i += 4) {
    const chunk = [0, 0, 0, 0];
    const n = Math.min(4, buf.length - i);
    for (let j = 0; j < n; j++) chunk[j] = buf[i + j];
    let v = ((chunk[0] << 24) >>> 0) + (chunk[1] << 16) + (chunk[2] << 8) + chunk[3];
    if (v === 0 && n === 4) { s += "z"; continue; }
    const d = [];
    for (let k = 0; k < 5; k++) { d.unshift(String.fromCharCode((v % 85) + 33)); v = Math.floor(v / 85); }
    s += d.slice(0, n + 1).join("");
  }
  return s;
}
