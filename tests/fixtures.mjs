/* Generates tiny synthetic test books (no copyrighted content):
   - fixtures/sample.epub       : 3 Arabic chapters, RTL spine
   - fixtures/styled.epub       : same book, but paragraphs and headings carry
                                  their own font CSS like real books
                                  (regression fixture for font controls)
   - fixtures/broken-spine.epub : same book with a dangling <itemref>, the way
                                  converted/OCR'd epubs ship; must still open
   - fixtures/sample.pdf        : 20 pages of simple text
   Run automatically by the e2e tests when the files are missing. */
import JSZip from "jszip";
import { mkdir, writeFile, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const DIR = fileURLToPath(new URL("./fixtures", import.meta.url));
export const EPUB_PATH = join(DIR, "sample.epub");
export const STYLED_EPUB_PATH = join(DIR, "styled.epub");
export const BROKEN_EPUB_PATH = join(DIR, "broken-spine.epub");
export const PDF_PATH = join(DIR, "sample.pdf");

const ARABIC = "هذا نصٌّ تجريبيٌّ لفحص قارئ الكتب. يقرأ من اليمين إلى اليسار، ويُعرض بخطٍّ عربيٍّ واضح. ";

async function makeEpub({ danglingSpine = false, styled = false } = {}) {
  const zip = new JSZip();
  zip.file("mimetype", "application/epub+zip", { compression: "STORE" });
  zip.file("META-INF/container.xml", `<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`);
  const chapters = [1, 2, 3];
  zip.file("content.opf", `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="id">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>كتاب تجريبي</dc:title>
    <dc:language>ar</dc:language>
    <dc:identifier id="id">reader-fixture</dc:identifier>
  </metadata>
  <manifest>
    ${chapters.map((n) => `<item id="c${n}" href="chapter${n}.xhtml" media-type="application/xhtml+xml"/>`).join("\n    ")}
  </manifest>
  <spine page-progression-direction="rtl">
    ${danglingSpine ? '<itemref idref="missing-cover"/>' : ""}
    ${chapters.map((n) => `<itemref idref="c${n}"/>`).join("\n    ")}
  </spine>
</package>`);
  for (const n of chapters) {
    const body = Array.from({ length: 12 }, (_, i) => `<p>الفصل ${n} — السطر ${i + 1}. ${ARABIC}</p>`).join("\n");
    // The styled variant mimics real-world books: absolute paragraph sizes
    // and explicit family rules in the book's own CSS, which used to defeat
    // the reader's font controls (body inheritance loses to direct rules).
    const bookCss = styled ? `<style>p,h1{font-family:'Times New Roman' !important}p{font-size:12pt !important;line-height:1.2 !important}</style>` : "";
    const heading = styled ? "<h1>عنوان الفصل</h1>" : "";
    zip.file(`chapter${n}.xhtml`, `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" dir="rtl" xml:lang="ar">
<head><title>الفصل ${n}</title>${bookCss}</head>
<body>${heading}${body}</body></html>`);
  }
  return zip.generateAsync({ type: "nodebuffer", mimeType: "application/epub+zip" });
}

/* Minimal hand-written PDF (uncompressed, Helvetica) with 20 pages. */
function makePdfBuffer(pages = 20) {
  const objects = [];
  const kids = [];
  objects.push("<< /Type /Catalog /Pages 2 0 R >>"); // 1
  objects.push(""); // 2 = pages, filled later
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"); // 3
  for (let i = 1; i <= pages; i++) {
    const content = `BT /F1 24 Tf 60 700 Td (Reader - test page ${i} of ${pages}) Tj ET`;
    objects.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    const contentObj = objects.length;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 420 760] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObj} 0 R >>`);
    kids.push(`${objects.length} 0 R`);
  }
  objects[1] = `<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${pages} >>`;

  let out = "%PDF-1.4\n";
  const offsets = [];
  objects.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

export async function ensureFixtures() {
  await mkdir(DIR, { recursive: true });
  const has = async (p) => !!(await stat(p).catch(() => null));
  if (!(await has(EPUB_PATH))) await writeFile(EPUB_PATH, await makeEpub());
  if (!(await has(STYLED_EPUB_PATH))) await writeFile(STYLED_EPUB_PATH, await makeEpub({ styled: true }));
  if (!(await has(BROKEN_EPUB_PATH))) await writeFile(BROKEN_EPUB_PATH, await makeEpub({ danglingSpine: true }));
  if (!(await has(PDF_PATH))) await writeFile(PDF_PATH, makePdfBuffer());
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await ensureFixtures();
  console.log("fixtures ready:", EPUB_PATH, BROKEN_EPUB_PATH, PDF_PATH);
}
