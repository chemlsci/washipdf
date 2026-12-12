/**
 * ポートフォリオ（複数のファイルを 1 つにまとめた PDF。Acrobat で作る。Outlook のメールをフォルダーごと PDF にしたものなど）を読む。
 * ポートフォリオの表紙のページには「Adobe Acrobat で開いてください」とだけ書かれていることが多く、中身は添付ファイルとして入っている。
 * 文書の /Collection があればポートフォリオ。フォルダーは /Collection /Folders の木で、ファイルの見出しの頭の「<番号>」がフォルダーの番号。
 */
import { PDFDict, type PDFDocument, PDFHexString, PDFName, PDFNumber, type PDFObject, PDFString } from "pdf-lib";
import { readAttachments } from "./attachments";

export interface PortfolioEntry {
  name: string;
  /** フォルダーの道筋（「受信トレイ/2026 年 11 月」など）。いちばん上なら空 */
  folder: string;
  bytes: Uint8Array;
  isPdf: boolean;
}

const text = (o: PDFObject | undefined): string => (o instanceof PDFString || o instanceof PDFHexString ? o.decodeText() : "");

export function isPortfolio(doc: PDFDocument): boolean {
  return doc.catalog.lookup(PDFName.of("Collection")) instanceof PDFDict;
}

/** ポートフォリオの中のファイルを、フォルダーの道筋つきで並べる。ポートフォリオでなければ null */
export function readPortfolio(doc: PDFDocument): PortfolioEntry[] | null {
  const col = doc.catalog.lookup(PDFName.of("Collection"));
  if (!(col instanceof PDFDict)) return null;
  // フォルダーの番号 → 道筋
  const paths = new Map<number, string>();
  const seen = new Set<PDFDict>();
  const walk = (f: PDFDict, parent: string, isRoot: boolean, depth: number) => {
    for (let node: PDFDict | undefined = f; node && !seen.has(node) && depth < 64; ) {
      seen.add(node);
      const id = node.lookup(PDFName.of("ID"));
      const name = text(node.lookup(PDFName.of("Name")));
      const path = isRoot ? "" : parent ? `${parent}/${name}` : name;
      if (id instanceof PDFNumber) paths.set(id.asNumber(), path);
      const child = node.lookup(PDFName.of("Child"));
      if (child instanceof PDFDict) walk(child, path, false, depth + 1);
      const next: PDFObject | undefined = node.lookup(PDFName.of("Next"));
      node = !isRoot && next instanceof PDFDict ? next : undefined;
    }
  };
  const folders = col.lookup(PDFName.of("Folders"));
  if (folders instanceof PDFDict) walk(folders, "", true, 0);
  const out: PortfolioEntry[] = [];
  for (const a of readAttachments(doc)) {
    const m = /^<(\d+)>/.exec(a.key ?? "");
    const folder = m ? (paths.get(Number(m[1])) ?? "") : "";
    const isPdf = a.bytes.length > 5 && String.fromCharCode(...a.bytes.subarray(0, 1024)).includes("%PDF-");
    out.push({ name: a.name.replace(/^<\d+>/, ""), folder, bytes: a.bytes, isPdf });
  }
  out.sort((x, y) => x.folder.localeCompare(y.folder) || x.name.localeCompare(y.name));
  return out;
}
