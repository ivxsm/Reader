/* Reader settings + library, persisted in Convex via /api. */
const $ = (s) => document.querySelector(s);
/* Single asset version: index.html sets window.__READER_V__ before app.js
   runs; sw.js derives its cache name from the ?v= on its own script URL. */
const APP_VERSION = "v" + (window.__READER_V__ || "35");

const FONTS = {
  amiri: "'Amiri', serif",
  naskh: "'Noto Naskh Arabic', serif",
  tajawal: "'Tajawal', sans-serif",
  kufi: "'Reem Kufi', sans-serif",
  system: "-apple-system, 'SF Arabic', sans-serif",
};
const THEMES = {
  light: { body: { background: "#f7f3ec", color: "#1f1b16" } },
  sepia: { body: { background: "#f4ecd8", color: "#3b2f22" } },
  dark: { body: { background: "#121212", color: "#ddd5c7" } },
};

/* Vendor libraries load lazily, only when a book of that format opens, so
   the library page pays no parse cost for the other format's engine. */
const __scripts = new Map();
function loadScriptOnce(key, src) {
  if (!__scripts.has(key)) {
    const p = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = src;
      s.onload = () => resolve();
      s.onerror = () => reject(new Error("Failed to load " + src));
      document.head.appendChild(s);
    });
    p.catch(() => __scripts.delete(key)); // allow retry after a failed load
    __scripts.set(key, p);
  }
  return __scripts.get(key);
}
function vendorUrl(name) {
  return new URL(`vendor/${name}?v=${APP_VERSION.slice(1)}`, document.baseURI).href;
}
async function ensureEpubLibs() {
  await loadScriptOnce("jszip", vendorUrl("jszip.min.js"));
  await loadScriptOnce("epub", vendorUrl("epub.min.js"));
  if (typeof ePub === "undefined") throw new Error("epub.js did not register (ePub global missing)");
}
// pdf.js >= 4 ships ESM only (no classic-script global), so it is loaded
// with a dynamic import. The module namespace is kept in pdfjsLib and
// used exactly like the old global (GlobalWorkerOptions, getDocument).
let pdfjsLib = null;
let pdfLibPromise = null;
async function ensurePdfLib() {
  if (pdfjsLib) return pdfjsLib;
  if (!pdfLibPromise) {
    pdfLibPromise = import(vendorUrl("pdf.min.mjs")).then((m) => { pdfjsLib = m; return m; });
    pdfLibPromise.catch(() => { pdfLibPromise = null; }); // allow retry after a failed load
  }
  return pdfLibPromise;
}


let settings = { fontSize: 20, lineHeight: 1.8, fontFamily: "amiri", theme: "sepia", epubStep: 50 };
let book = null, rendition = null, currentBookId = null;
let epubState = null;
let saveTimer = null;


/* ===== Storage: on-device only (IndexedDB). Nothing is uploaded. ===== */

const IDB_NAME = "reader", IDB_VER = 1;
let idbPromise = null;
function openDb() {
  if (!idbPromise) idbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, IDB_VER);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("books")) db.createObjectStore("books", { keyPath: "id" });
      if (!db.objectStoreNames.contains("progress")) db.createObjectStore("progress", { keyPath: "bookId" });
      if (!db.objectStoreNames.contains("highlights")) {
        db.createObjectStore("highlights", { keyPath: "id" }).createIndex("by_book", "bookId");
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return idbPromise;
}
async function idbTx(store, mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const out = fn(tx.objectStore(store));
    tx.oncomplete = () => resolve(out && "result" in out ? out.result : undefined);
    tx.onerror = () => reject(tx.error);
  });
}
const idbPut = (store, value) => idbTx(store, "readwrite", (s) => s.put(value));
const idbGet = (store, key) => idbTx(store, "readonly", (s) => s.get(key));
const idbAll = (store) => idbTx(store, "readonly", (s) => s.getAll());
const idbDel = (store, key) => idbTx(store, "readwrite", (s) => s.delete(key));

const LocalStore = {
  async list() {
    const rows = await idbAll("books");
    return rows.sort((a, b) => b.addedAt - a.addedAt)
      .map((b) => ({ id: b.id, title: b.title, size: b.size }));
  },
  async blob(id) {
    const row = await idbGet("books", id);
    if (!row) throw new Error("الكتاب غير موجود في المكتبة المحلية");
    return row.blob.arrayBuffer();
  },
  async add(file, title) {
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    const id = "local-" + (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(36).slice(2));
    try {
      await idbPut("books", { id, title, size: file.size, blob: file, addedAt: Date.now() });
    } catch (e) {
      const q = e && (e.name === "QuotaExceededError" || /quota/i.test(String(e.message)));
      throw new Error(q ? "لا توجد مساحة كافية على الجهاز لهذا الملف" : String(e.message || e));
    }
    return id;
  },
  async remove(id) {
    await idbDel("books", id);
    await idbDel("progress", id).catch(() => {});
    const db = await openDb();
    await new Promise((resolve) => {
      const tx = db.transaction("highlights", "readwrite");
      const idx = tx.objectStore("highlights").index("by_book");
      idx.openCursor(IDBKeyRange.only(id)).onsuccess = (ev) => {
        const cur = ev.target.result;
        if (cur) { cur.delete(); cur.continue(); }
      };
      tx.oncomplete = resolve; tx.onerror = resolve;
    });
  },
  async getProgress(id) { return (await idbGet("progress", id)) || null; },
  async saveProgress(id, cfi, percent) {
    await idbPut("progress", { bookId: id, cfi, percent, updatedAt: Date.now() });
  },
};

/* ===== Marker highlights (always stored locally, never uploaded) ===== */

const HL_COLORS = {
  yellow: "rgba(255,224,106,.5)",
  green: "rgba(154,222,138,.5)",
  pink: "rgba(255,159,182,.5)",
  blue: "rgba(143,200,255,.5)",
};

/* SVG fills for EPUB annotations (epub.js draws them inside the section). */
const EPUB_HL_FILL = { yellow: "#ffe06a", green: "#9ade8a", pink: "#ff9fb6", blue: "#8fc8ff" };

/* A stored CFI can go stale when normalizeEpub rewrites text or repairs
   the spine. Registering it anyway makes epub.js log "No startContainer
   found" on every render/resize and can throw inside its attach code, so
   validate first and prune rows that no longer resolve. */
function epubCfiValid(row) {
  try {
    if (!rendition || !book || !book.spine || !row || !row.cfi) return false;
    const svc = rendition.epubcfi;
    if (svc && typeof svc.parse === "function" && !svc.parse(row.cfi)) return false;
    if (svc && typeof svc.getSpinePos === "function") {
      const p = svc.getSpinePos(row.cfi);
      if (p == null || p < 0 || p >= book.spine.length) return false;
    }
    return true;
  } catch (e) { return false; }
}
function addEpubAnnotation(row) {
  if (!rendition || !epubState || !row || !row.cfi) return;
  if (!epubCfiValid(row)) {
    epubState.anns.delete(row.id);
    idbDel("highlights", row.id).catch(() => {});
    return;
  }
  try {
    rendition.annotations.highlight(
      row.cfi, { id: row.id }, null, "epub-hl",
      { fill: EPUB_HL_FILL[row.color] || EPUB_HL_FILL.yellow, "fill-opacity": "0.4", "mix-blend-mode": "multiply" }
    );
  } catch (e) { /* a stale CFI must never break the page */ }
}

async function loadHighlights(bookId) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("highlights", "readonly");
    const rq = tx.objectStore("highlights").index("by_book").getAll(IDBKeyRange.only(bookId));
    rq.onsuccess = () => resolve(rq.result || []);
    rq.onerror = () => reject(rq.error);
  });
}

function hlList(st, page) {
  if (!st.hlByPage.has(page)) st.hlByPage.set(page, []);
  return st.hlByPage.get(page);
}

function renderHighlights(st, page) {
  const wrap = st.wraps[page - 1];
  if (!wrap) return;
  const layer = wrap.querySelector(".hl-layer");
  if (!layer) return;
  layer.replaceChildren(...hlList(st, page).map((h) => {
    const d = document.createElement("div");
    d.className = "hl-rect";
    d.style.left = (h.rect.x * 100) + "%";
    d.style.top = (h.rect.y * 100) + "%";
    d.style.width = (h.rect.w * 100) + "%";
    d.style.height = (h.rect.h * 100) + "%";
    d.style.background = HL_COLORS[h.color] || HL_COLORS.yellow;
    return d;
  }));
}

/* Undo the last highlight action (added or deleted) for this book session. */
function undoEpubHighlight() {
  const st = epubState;
  if (!st || !st.undo.length) return false;
  const last = st.undo.pop();
  if (last.type === "add") {
    st.anns.delete(last.id);
    try { rendition.annotations.remove(last.cfi, "highlight"); } catch (e) {}
    idbDel("highlights", last.id).catch(() => {});
  } else {
    st.anns.set(last.row.id, last.row);
    try { addEpubAnnotation(last.row); } catch (e) {}
    idbPut("highlights", last.row).catch(() => {});
  }
  $("#hlUndo").disabled = !st.undo.length;
  if (navigator.vibrate) { try { navigator.vibrate(12); } catch (e) {} }
  return true;
}

function undoHighlight() {
  if (!pdfState && epubState) return undoEpubHighlight();
  const st = pdfState; if (!st || !st.undo || !st.undo.length) return false;
  const last = st.undo.pop();
  if (last.type === "add") {
    st.hlByPage.set(last.hl.page, hlList(st, last.hl.page).filter((h) => h.id !== last.hl.id));
    idbDel("highlights", last.hl.id).catch(() => {});
  } else {
    hlList(st, last.hl.page).push(last.hl);
    idbPut("highlights", last.hl).catch(() => {});
  }
  renderHighlights(st, last.hl.page);
  $("#hlUndo").disabled = !st.undo.length;
  if (navigator.vibrate) { try { navigator.vibrate(12); } catch (e) {} }
  return true;
}

function toggleMarker(on) {
  if (!pdfState && epubState) {
    const st = epubState;
    st.marker = on == null ? !st.marker : on;
    $("#markerBtn").classList.toggle("active", st.marker);
    $("#hlBar").hidden = !st.marker;
    $("#hlUndo").disabled = !st.undo.length;
    if (st.marker) st.color = st.color || "yellow";
    if (st.touchOverlay) st.touchOverlay.hidden = st.marker;
    // Reading mode disables text selection in chapter iframes (see
    // epubCssText) so the iOS callout cannot steal drags/taps; marker
    // mode re-enables it so highlights can be selected.
    if (rendition) for (const c of rendition.getContents()) {
      try { c.document.documentElement.classList.toggle("reader-select", st.marker); } catch (e) {}
    }
    refreshHlDots();
    return;
  }
  const st = pdfState; if (!st || !st.capture) return;
  st.marker = on == null ? !st.marker : on;
  $("#markerBtn").classList.toggle("active", st.marker);
  $("#hlBar").hidden = !st.marker;
  st.capture.hidden = !st.marker;
  $("#hlUndo").disabled = !st.undo.length;
  if (st.marker) {
    const r = st.viewer.getBoundingClientRect();
    Object.assign(st.capture.style, {
      top: r.top + "px", left: r.left + "px",
      width: r.width + "px", height: r.height + "px",
    });
  }
  refreshHlDots();
}

function refreshHlDots() {
  const st = pdfState || epubState;
  for (const d of $("#hlBar").querySelectorAll(".hl-dot")) {
    d.classList.toggle("active", !!(st && d.dataset.color === st.color));
  }
}

$("#markerBtn").addEventListener("click", () => toggleMarker());
$("#hlBar").addEventListener("click", (e) => {
  const dot = e.target.closest(".hl-dot");
  if (dot) {
    const st = pdfState || epubState; if (!st) return;
    st.color = dot.dataset.color;
    localStorage.setItem("hlColor", st.color);
    refreshHlDots();
    return;
  }
  if (e.target.closest("#hlUndo")) { undoHighlight(); return; }
  if (e.target.closest("#hlDone")) toggleMarker(false);
});
document.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && (e.key === "z" || e.key === "Z") && (pdfState || epubState)) {
    e.preventDefault();
    undoHighlight();
  }
});

/* Reader preferences live on the device. */
function localSettings() { try { return JSON.parse(localStorage.getItem("readerSettings") || "null"); } catch (e) { return null; } }
function saveLocalSettings() { localStorage.setItem("readerSettings", JSON.stringify(settings)); }



/* Some PDF->EPUB converters store Arabic as presentation forms (U+FB50-U+FEFF)
   in visual (reversed) order, which renders as disconnected unjoinable letters.
   Detect it and restore logical order: reverse RTL runs, keep LTR runs
   (Latin words, digits) intact, then NFKC-normalize back to base letters. */
const PRES_FORMS = /[\uFB50-\uFDFF\uFE70-\uFEFF]/;
const LTR_CHARS = /[A-Za-z0-9\u00C0-\u024F\u0660-\u0669]/;
const graphemes = (s) => (typeof Intl !== "undefined" && Intl.Segmenter)
  ? [...new Intl.Segmenter("ar", { granularity: "grapheme" }).segment(s)].map((x) => x.segment)
  : [...s];
function fixVisualWord(w) {
  // Lam+shadda ligatures (FC5E-FC63) lose the lam in NFKC and vowel
  // presentation forms gain a leading space — repair both before normalizing.
  w = w.replace(/[\uFB50-\uFEFF]/g, (c) => {
    const n = c.normalize("NFKC");
    if (n.startsWith(" ")) {
      return (c >= "\uFC5E" && c <= "\uFC63" ? "ل" : "") + n.replace(/ /g, "");
    }
    return c;
  });
  const runs = [];
  let i = 0;
  while (i < w.length) {
    const isL = LTR_CHARS.test(w[i]);
    let j = i;
    while (j < w.length && LTR_CHARS.test(w[j]) === isL) j++;
    runs.push({ ltr: isL, text: w.slice(i, j) });
    i = j;
  }
  let out = "";
  for (let k = runs.length - 1; k >= 0; k--) {
    const r = runs[k];
    out += r.ltr ? r.text : graphemes(r.text).reverse().join("");
  }
  out = out.normalize("NFKC");
  // The converter also transposes the definite article: stored "الم" comes
  // back as "امل". Fix it only inside words that mix presentation forms and
  // plain letters, so genuine words like "املأ" elsewhere stay untouched.
  out = out.replace(/^([وفبك]?)(امل)(?=[\u0621-\u064A\u0671-\u06D3])/, "$1الم");
  return out;
}
function fixVisualOrder(s) {
  if (!PRES_FORMS.test(s)) return s;
  // Visual order is reversed at the word level too; whitespace tokens are
  // symmetric so a plain reverse of the token list restores reading order.
  return s.split(/(\s+)/).reverse()
    .map((tok) => (/^\s+$/.test(tok) ? tok : (PRES_FORMS.test(tok) || /[\u0621-\u064A]/.test(tok) ? fixVisualWord(tok) : tok)))
    .join("");
}

/* Plenty of real-world epubs list spine entries that have no matching
   manifest item (converted/OCR'd files especially). epub.js builds a spine
   section for the dangling idref anyway and then throws on the undefined
   href, which kills the whole render. Drop those itemrefs before opening. */
async function repairOpf(zip) {
  let opfPath = null;
  const container = zip.file("META-INF/container.xml");
  if (container) {
    const xml = await container.async("string");
    const m = /full-path\s*=\s*"([^"]+)"/i.exec(xml);
    if (m) opfPath = m[1].replace(/^\.\//, "");
  }
  if (!opfPath || !zip.file(opfPath)) {
    opfPath = Object.keys(zip.files).find((n) => /\.opf$/i.test(n) && !zip.files[n].dir);
  }
  if (!opfPath || !zip.file(opfPath)) return false;

  const text = await zip.file(opfPath).async("string");
  const doc = new DOMParser().parseFromString(text, "application/xml");
  if (doc.getElementsByTagName("parsererror").length) return false;

  const byName = (name) => Array.from(doc.getElementsByTagName("*")).filter((el) => el.localName === name);
  const items = byName("item");
  const hrefById = new Map();
  for (const it of items) {
    const id = it.getAttribute("id"), href = it.getAttribute("href");
    if (id && href) hrefById.set(id, href);
  }
  const present = new Set(Object.keys(zip.files).filter((n) => !zip.files[n].dir));
  const fileAbsent = (href) => {
    const r = resolveZipPath(opfPath, href);
    return r != null && !present.has(r);
  };
  let dropped = 0;
  const liveRefs = new Set();
  for (const ref of byName("itemref")) {
    const idref = ref.getAttribute("idref");
    const href = idref ? hrefById.get(idref) : null;
    if (!idref || !href || fileAbsent(href)) { ref.parentNode.removeChild(ref); dropped++; }
    else liveRefs.add(idref);
  }
  // Manifest entries (nav, fonts, images) pointing at files that are not in
  // the zip make epub.js log and 404 on every section render. Drop the ones
  // no surviving spine entry references; spine entries were handled above.
  for (const it of items) {
    const id = it.getAttribute("id"), href = it.getAttribute("href");
    if (id && href && !liveRefs.has(id) && fileAbsent(href)) {
      it.parentNode.removeChild(it); dropped++;
    }
  }
  if (!dropped) return false;
  zip.file(opfPath, new XMLSerializer().serializeToString(doc));
  return true;
}

/* Resolve a zip-relative reference against the file containing it.
   Returns null for empty/fragment-only references. */
function resolveZipPath(fromName, ref) {
  if (ref == null) return null;
  let r = String(ref).trim().split(/[?#]/)[0];
  if (!r) return null;
  try { r = decodeURIComponent(r); } catch (e) { /* keep raw */ }
  const base = fromName && fromName.includes("/") ? fromName.slice(0, fromName.lastIndexOf("/") + 1) : "";
  const out = [];
  for (const p of (base + r).split("/")) {
    if (p === "" || p === ".") continue;
    if (p === "..") out.pop();
    else out.push(p);
  }
  return out.join("/");
}
function refAbsent(fromName, ref, present) {
  if (ref == null) return false;
  const r = String(ref).trim();
  if (!r || r.startsWith("#") || /^(https?:|data:|blob:|mailto:|javascript:|\/\/)/i.test(r)) return false;
  const resolved = resolveZipPath(fromName, r);
  return resolved != null && resolved !== "" && !present.has(resolved);
}

/* Real-world chapters frequently use HTML named entities (&nbsp; and
   friends) that XML parsers reject outright, leaving epub.js with a
   parsererror document instead of the chapter. Replace every named
   entity outside the XML five with its numeric character reference. */
const XML_ENTITIES = new Set(["amp", "lt", "gt", "quot", "apos"]);
let __entityTa = null;
function sanitizeXmlEntities(text) {
  if (!text.includes("&")) return text;
  return text.replace(/&([A-Za-z][A-Za-z0-9]+);/g, (m, name) => {
    if (XML_ENTITIES.has(name)) return m;
    if (!__entityTa) __entityTa = document.createElement("textarea");
    __entityTa.innerHTML = m;
    const decoded = __entityTa.value;
    if (!decoded || decoded === m) return "";
    return [...decoded].map((c) => "&#" + c.codePointAt(0) + ";").join("");
  });
}
function fixCssUrls(text, fromName, present) {
  return text.replace(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/g, (m, q, u) =>
    refAbsent(fromName, u, present) ? "url(data:,)" : m);
}

/* Remove references to files that are not in the zip from a parsed chapter
   document, so epub.js never logs/fetches them per section. Returns true
   when anything changed. */
function stripAbsentRefs(doc, fromName, present) {
  let touched = false;
  const killAttr = (el, attr) => {
    const v = el.getAttribute(attr);
    if (v && refAbsent(fromName, v, present)) { el.removeAttribute(attr); touched = true; }
  };
  for (const el of doc.querySelectorAll("link[href], script[src]")) {
    const v = el.getAttribute("href") || el.getAttribute("src");
    if (v && refAbsent(fromName, v, present)) { el.remove(); touched = true; }
  }
  for (const el of doc.querySelectorAll("img[src], source[src], video[src], audio[src], embed[src], iframe[src], a[href], image[href], image[xlink\\:href]")) {
    killAttr(el, "src"); killAttr(el, "href"); killAttr(el, "xlink:href");
  }
  for (const el of doc.querySelectorAll("style")) {
    const fixed = fixCssUrls(el.textContent || "", fromName, present);
    if (fixed !== el.textContent) { el.textContent = fixed; touched = true; }
  }
  return touched;
}

/* Repair every XHTML file in the epub that needs it. Each file is handled
   in isolation: one unparseable chapter must never discard the OPF repair
   or the fixes already applied to other chapters. Returns the original
   buffer untouched when nothing looks broken. */
async function normalizeEpub(buf) {
  if (typeof JSZip === "undefined") return buf;
  const zip = await JSZip.loadAsync(buf);
  let changed = false;
  try { changed = await repairOpf(zip); } catch (e) { /* keep the rest of the pass */ }
  const present = new Set(Object.keys(zip.files).filter((n) => !zip.files[n].dir));
  const names = Object.keys(zip.files).filter((n) => /\.(xhtml|html|htm)$/i.test(n) && !zip.files[n].dir);
  for (const name of names) {
    try {
      const file = zip.file(name);
      if (!file) continue;
      const orig = await file.async("string");
      let text = sanitizeXmlEntities(orig);
      let doc = new DOMParser().parseFromString(text, "application/xhtml+xml");
      const broken = !doc.body || (doc.documentElement && doc.documentElement.localName === "parsererror") || !!doc.querySelector("parsererror");
      if (!broken) {
        let touched = stripAbsentRefs(doc, name, present);
        if (PRES_FORMS.test(text)) {
          const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
          let node;
          while ((node = walker.nextNode())) {
            const fixed = fixVisualOrder(node.nodeValue);
            if (fixed !== node.nodeValue) { node.nodeValue = fixed; touched = true; }
          }
        }
        if (touched) text = new XMLSerializer().serializeToString(doc);
      }
      if (text !== orig) { zip.file(name, text); changed = true; }
    } catch (e) { /* one bad chapter never discards the other repairs */ }
  }
  for (const name of Object.keys(zip.files).filter((n) => /\.css$/i.test(n) && !zip.files[n].dir)) {
    try {
      const orig = await zip.file(name).async("string");
      const fixed = fixCssUrls(orig, name, present);
      if (fixed !== orig) { zip.file(name, fixed); changed = true; }
    } catch (e) { /* ignore a single unreadable stylesheet */ }
  }
  if (!changed) return buf;
  return zip.generateAsync({ type: "arraybuffer", mimeType: "application/epub+zip" });
}

/* ===== Library ===== */

async function loadSettings() {
  settings = localSettings() || settings;
  document.documentElement.dataset.theme = settings.theme;
  renderSettings();
}

function renderSettings() {
  $("#fontSizeVal").textContent = settings.fontSize;
  $("#lineHeightVal").textContent = settings.lineHeight;
  $("#stepVal").textContent = pdfStep() + "%";
  $("#epubStepVal").textContent = Math.min(100, Math.max(10, settings.epubStep || 50)) + "%";
  for (const b of $("#fontChips").children) b.classList.toggle("active", b.dataset.font === settings.fontFamily);
  for (const b of $("#themeChips").children) b.classList.toggle("active", b.dataset.theme === settings.theme);
  document.documentElement.dataset.theme = settings.theme;
}

/* epub.js themes.fontSize() only puts an inline font-size on <body>
   (without !important), and book stylesheets set font-size on p/div/…
   directly. A direct rule on an element always beats a value inherited
   from body, so the settings appeared to do nothing on most real books.
   Fix: inject our own <style> into every chapter iframe, targeting the
   text elements themselves with !important, appended last in <head>.
   Headings keep a multiplier of the chosen size; inline elements inherit
   from their block so emphasis sizes survive. */
function epubCssText() {
  const s = settings.fontSize, lh = settings.lineHeight;
  const fam = FONTS[settings.fontFamily] || FONTS.amiri;
  const th = (THEMES[settings.theme] || THEMES.sepia).body;
  const size = (n) => Math.round(s * n) + "px";
  const text = "body p, body div, body li, body td, body th, body blockquote, body section, body article, body figcaption, body dt, body dd";
  const inline = "body span, body a, body em, body strong, body b, body i, body u, body font";
  return [
    `html, body { font-family: ${fam} !important; font-size: ${s}px !important; line-height: ${lh} !important; touch-action: none; -webkit-touch-callout: none; background: ${th.background} !important; color: ${th.color} !important; }`,
    `html:not(.reader-select) body { -webkit-user-select: none; user-select: none; }`,
    `html.reader-select body { -webkit-user-select: text; user-select: text; }`,
    `html.reader-select { touch-action: pan-y; }`,
    `${text} { font-family: ${fam} !important; font-size: ${s}px !important; line-height: ${lh} !important; }`,
    `body h1 { font-size: ${size(1.8)} !important; line-height: ${lh} !important; }`,
    `body h2 { font-size: ${size(1.5)} !important; line-height: ${lh} !important; }`,
    `body h3 { font-size: ${size(1.3)} !important; line-height: ${lh} !important; }`,
    `body h4 { font-size: ${size(1.15)} !important; line-height: ${lh} !important; }`,
    `body h5 { font-size: ${size(1.05)} !important; line-height: ${lh} !important; }`,
    `body h6 { font-size: ${s}px !important; line-height: ${lh} !important; }`,
    `${inline} { font-size: inherit !important; line-height: inherit !important; font-family: inherit !important; }`,
    `body small { font-size: ${size(0.85)} !important; }`,
    `body sup, body sub { font-size: ${size(0.75)} !important; line-height: 1 !important; }`,
  ].join("\n");
}
function applyEpubCss(doc) {
  if (!doc || !doc.head || !doc.body) return;
  let st = doc.getElementById("reader-epub-css");
  if (!st) {
    st = doc.createElement("style");
    st.id = "reader-epub-css";
    doc.head.appendChild(st); // last, so it wins ties against book CSS
  }
  const css = epubCssText();
  if (st.textContent !== css) st.textContent = css;
}

function applyToRendition() {
  if (!rendition) return;
  // Snapshot the scroll position so a font change can rescale it: taller
  // text must not leave the reader looking at earlier content.
  const box = document.querySelector("#viewer .epub-container");
  const h0 = box && box.scrollHeight, t0 = box && box.scrollTop;
  // All styling (size, family, line-height, theme colors) lives in the
  // injected stylesheet. epub.js themes.select()/override() append fresh
  // rules on every call and leaked duplicates per settings click, so they
  // are deliberately not used here anymore.
  for (const c of rendition.getContents()) applyEpubCss(c.document);
  if (box && h0 > 0 && box.scrollHeight !== h0) box.scrollTop = t0 * (box.scrollHeight / h0);
}

async function saveSettings() {
  renderSettings();
  applyToRendition();
  saveLocalSettings();
}

document.querySelectorAll("[data-step]").forEach((btn) =>
  btn.addEventListener("click", () => {
    if (btn.dataset.step === "pstep") {
      const v = Math.min(95, Math.max(40, pdfStep() + Number(btn.dataset.dir) * 5));
      localStorage.setItem("pdfStep", v);
      renderSettings();
      return;
    }
    if (btn.dataset.step === "epubstep") {
      settings.epubStep = Math.min(100, Math.max(10, (settings.epubStep || 50) + Number(btn.dataset.dir) * 5));
      saveSettings();
      return;
    }
    if (btn.dataset.step === "size") settings.fontSize = Math.min(40, Math.max(12, settings.fontSize + Number(btn.dataset.dir)));
    else settings.lineHeight = Math.round(Math.min(2.6, Math.max(1.2, settings.lineHeight + Number(btn.dataset.dir) * 0.1)) * 10) / 10;
    saveSettings();
  })
);
$("#fontChips").addEventListener("click", (e) => {
  const b = e.target.closest("[data-font]"); if (!b) return;
  settings.fontFamily = b.dataset.font; saveSettings();
});
$("#themeChips").addEventListener("click", (e) => {
  const b = e.target.closest("[data-theme]"); if (!b) return;
  settings.theme = b.dataset.theme; saveSettings();
});

/* ===== Library ===== */

function fmtSize(n) {
  return n > 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.round(n / 1024) + " KB";
}
function esc(s) { return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }

async function renderLibrary() {
  const list = $("#bookList");
  let books = [];
  try { books = await LocalStore.list(); }
  catch (e) {
    list.innerHTML = `<div class="empty">تعذر تحميل المكتبة<br/>${esc(String(e.message || e))}</div>`;
    return;
  }
  if (!books.length) {
    list.innerHTML = `<div class="empty">المكتبة فارغة<br/>أضف ملف EPUB أو PDF من جهازك — يبقى على جهازك فقط</div>`;
    return;
  }
  list.innerHTML = books.map((b) => `
    <div class="book" data-id="${b.id}" data-title="${esc(b.title)}">
      <div class="meta">
        <div class="title">${esc(b.title)}</div>
        <div class="sub">${fmtSize(b.size)}</div>
      </div>
      <button class="del" data-del="${b.id}">🗑</button>
    </div>`).join("");
}


$("#bookList").addEventListener("click", async (e) => {
  const del = e.target.closest("[data-del]");
  if (del) {
    e.stopPropagation();
    if (confirm("حذف هذا الكتاب؟")) {
      await LocalStore.remove(del.dataset.del);
      renderLibrary();
    }
    return;
  }
  const item = e.target.closest("[data-id]");
  if (item) openBook(item.dataset.id);
});

$("#uploadBtn").addEventListener("click", () => $("#fileInput").click());
$("#fileInput").addEventListener("change", async (e) => {
  for (const file of e.target.files) {
    const title = file.name.replace(/\.(epub|pdf)$/i, "");
    try { await LocalStore.add(file, title); }
    catch (err) { alert(String((err && err.message) || err || "Unknown error")); }
  }
  e.target.value = "";
  renderLibrary();
});

/* ===== Reader ===== */

async function openBook(id) {
  currentBookId = id;
  $("#library").hidden = true;
  $("#reader").hidden = false;
  $("#viewer").innerHTML = `<div class="loading">جارٍ فتح الكتاب…</div>`;

  let buf;
  try {
    buf = await LocalStore.blob(id);
  } catch (e) {
    $("#viewer").innerHTML = `<div class="loading error">${esc(String(e.message || e))}</div>`;
    return;
  }
  $("#viewer").innerHTML = "";
  viewerClass(false);
  const head = new Uint8Array(buf.slice(0, 5));
  if (String.fromCharCode.apply(null, head) === "%PDF-") return openPdf(id, buf);
  try { await ensureEpubLibs(); }
  catch (e) {
    $("#viewer").innerHTML = `<div class="loading error">تعذر تحميل مكتبة epub.js<br/>${esc(String((e && e.message) || e))}</div>`;
    return;
  }
  try { buf = await normalizeEpub(buf); } catch (e) { /* keep the original file */ }

  // A broken package (missing manifest items, damaged OPF, DRM) rejects
  // book.opened; without this guard the reader stayed blank with no message.
  try {
    book = ePub(buf);
    await book.opened;
  } catch (e) {
    $("#viewer").innerHTML = `<div class="loading error">تعذر فتح كتاب EPUB — الملف تالف أو محمي<br/>${esc(String(e.message || e))}</div>`;
    return;
  }
  if (!book.spine || !book.spine.length) {
    $("#viewer").innerHTML = `<div class="loading error">لا توجد صفحات قابلة للعرض في هذا الملف</div>`;
    return;
  }
  const meta = (book.package && book.package.metadata) || {};
  const dirHint = String(meta.direction || (book.spine && book.spine.direction) || "").toLowerCase();
  let rtl = dirHint === "rtl" || String(meta.language || "").toLowerCase().startsWith("ar");
  // Converted books often carry no language and no page-progression-direction.
  // Guessing LTR on an Arabic book flipped every tap and swipe, so sniff the
  // first sections for Arabic letters before choosing a pagination direction.
  if (!dirHint && !String(meta.language || "").trim()) {
    let arabic = 0, latin = 0;
    for (const item of book.spine.spineItems.slice(0, 8)) {
      try {
        const doc = await book.load(item.href);
        const t = (doc && doc.body && doc.body.textContent) || "";
        arabic += (t.match(/[\u0600-\u06FF]/g) || []).length;
        latin += (t.match(/[A-Za-z]/g) || []).length;
      } catch (e) { /* unreadable section, try the next one */ }
    }
    // This reader is built for Arabic books, so ties stay right-to-left.
    rtl = arabic >= latin;
  }
  rendition = book.renderTo("viewer", {
    width: "100%", height: "100%",
    // Continuous scrolled flow: sections stack vertically and the finger
    // scrolls them like the PDF reader. The paginated flow made vertical
    // drags do nothing (the iframe body hid overflow), leaving only the
    // left/right tap zones to turn pages.
    flow: "scrolled", manager: "continuous",
    allowScriptedContent: false,
    direction: rtl ? "rtl" : "ltr",
  });
  // No epub.js theme registration: applyToRendition() injects one
  // stylesheet per chapter with !important, which cannot leak rules and
  // wins against book CSS (see epubCssText).
  applyToRendition();

  const { title } = (await LocalStore.list()).find((b) => b.id === id) || {};
  $("#bookTitle").textContent = title || "";

  let startCfi;
  try { const p = await LocalStore.getProgress(id); startCfi = (p && p.cfi) || undefined; } catch (e) {}

  const viewer = $("#viewer");
  epubState = {
    book, bookId: id, rtl,
    marker: false,
    color: localStorage.getItem("hlColor") || "yellow",
    anns: new Map(),
    undo: [],
    zoom: { s: 1, x: 0, y: 0 },
  };

  /* ----- zoom: scale the epub container, same feel as the PDF reader ----- */
  const epubBox = () => viewer.querySelector(".epub-container");
  const applyZoom = () => {
    const box = epubBox(); if (!box) return;
    const z = epubState.zoom;
    box.style.transformOrigin = "0 0";
    const zoomed = !(z.s === 1 && !z.x && !z.y);
    box.style.transform = zoomed ? `translate(${z.x}px, ${z.y}px) scale(${z.s})` : "";
    // Permanent will-change promotes the scroller to its own layer even at
    // scale 1, which degrades iOS momentum scrolling. Hint only while zoomed.
    box.style.willChange = zoomed ? "transform" : "";
  };
  const clampZoom = () => {
    const z = epubState.zoom, w = viewer.clientWidth, h = viewer.clientHeight;
    if (z.s <= 1) { z.s = 1; z.x = 0; z.y = 0; return; }
    z.x = Math.min(0, Math.max(w - w * z.s, z.x));
    z.y = Math.min(0, Math.max(h - h * z.s, z.y));
  };
  const zoomTo = (scale, at) => {
    const z = epubState.zoom;
    const next = Math.min(4, Math.max(1, scale));
    if (next === z.s) return;
    z.x = at.x - (at.x - z.x) * (next / z.s);
    z.y = at.y - (at.y - z.y) * (next / z.s);
    z.s = next;
    clampZoom(); applyZoom();
  };

  /* ----- highlights: epub.js CFI annotations over the selected text ----- */
  const contentsOf = (doc) => rendition.getContents().find((c) => c.document === doc) || null;
  const selectionRange = (doc) => {
    const sel = doc.getSelection ? doc.getSelection() : null;
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    const r = sel.getRangeAt(0);
    return r && !r.collapsed ? r : null;
  };

  let turning = false;
  const turn = async (dir) => {
    if (!rendition || turning) return;
    turning = true;
    try {
      // In the continuous scrolled manager, next()/prev() scroll by one
      // viewport height (and load neighbouring sections as needed), so a
      // tap advances a screenful like the PDF reader. The old fallback
      // that jumped to the neighbouring section when the CFI had not
      // changed yet raced the scroll animation and skipped whole
      // chapters — and is unnecessary now that sections stack vertically.
      if (dir > 0) await rendition.next(); else await rendition.prev();
    } catch (e) { /* never let a gesture throw */ }
    turning = false;
  };
  // Tap scrolls by the user's EPUB tap step (settings sheet, % of the
  // viewport height) with a short eased animation. Left tap advances
  // (down, RTL), right tap goes back (up). Swipe still page-turns.
  const epubStepScroll = (dir) => {
    const box = epubBox();
    if (!box || !epubState) { turn(dir); return; }
    if (epubState.scrollAnim) cancelAnimationFrame(epubState.scrollAnim);
    const pct = Math.min(100, Math.max(10, settings.epubStep || 50)) / 100;
    const startTop = box.scrollTop;
    const dist = dir * box.clientHeight * pct;
    const dur = 300, t0 = performance.now();
    const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
    const stepFn = (now) => {
      if (!epubState || pdfState) return;
      const k = Math.min(1, (now - t0) / dur);
      box.scrollTop = startTop + dist * ease(k);
      epubState.scrollAnim = k < 1 ? requestAnimationFrame(stepFn) : null;
    };
    epubState.scrollAnim = requestAnimationFrame(stepFn);
  };
  const tapAt = (xInViewer) => {
    if (!rendition) return;
    const w = viewer.clientWidth;
    const leftThird = xInViewer < w / 3, rightThird = xInViewer > (2 * w) / 3;
    if (!leftThird && !rightThird) { toggleImmersive(); return; }
    if (leftThird) epubStepScroll(1);
    else if (rightThird) epubStepScroll(-1);
  };

  const bindGestures = (doc, inFrame) => {
    let start = null, last = null, pinch = null, mode = null, startAt = 0;
    let moved = false, dragOwned = false, dragging = false, dragBaseTop = 0, lastScrollSeen = 0;
    let lastTap = { t: 0, x: 0, y: 0 };
    const TAP_MS = 500;
    const slop = () => Math.max(12, Math.round(viewer.clientWidth * 0.02));
    const fireTap = (clientX, clientY) => {
      const now = Date.now();
      if (now - lastTap.t < 400 && Math.hypot(clientX - lastTap.x, clientY - lastTap.y) < 24) return;
      lastTap = { t: now, x: clientX, y: clientY };
      tapAt(toViewer(clientX, clientY).x);
    };

    // The iframe is scaled by pinch zoom, so map iframe coordinates back
    // into the viewer before testing tap zones.
    const toViewer = (clientX, clientY) => {
      const vr = viewer.getBoundingClientRect();
      if (!inFrame) return { x: clientX - vr.left, y: clientY - vr.top };
      const frame = doc.defaultView.frameElement;
      const fr = frame.getBoundingClientRect();
      const k = fr.width / (frame.offsetWidth || fr.width || 1);
      return { x: fr.left + clientX * k - vr.left, y: fr.top + clientY * k - vr.top };
    };
    const dist = (a, b) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);

    doc.addEventListener("touchstart", (e) => {
      if (!rendition || pdfState) return;
      if (epubState && epubState.scrollAnim) { cancelAnimationFrame(epubState.scrollAnim); epubState.scrollAnim = null; }
      if (e.touches.length === 2) {
        start = last = null; mode = "pinch"; moved = true;
        pinch = { d0: dist(e.touches[0], e.touches[1]), s0: epubState.zoom.s };
        return;
      }
      pinch = null; mode = null; moved = false; dragOwned = false; dragging = false;
      const t = e.touches[0];
      start = last = { x: t.clientX, y: t.clientY };
      startAt = Date.now();
      const b0 = epubBox(); lastScrollSeen = b0 ? b0.scrollTop : 0;
    }, { passive: true });

    doc.addEventListener("touchmove", (e) => {
      if (!rendition || pdfState) return;
      if (mode === "pinch" && pinch && e.touches.length === 2) {
        // Guarded: once Chrome claims a gesture as a scroll, touchmove
        // arrives with cancelable=false and preventDefault() only logs
        // an "ignored attempt to cancel" console error.
        if (e.cancelable) e.preventDefault();
        if (pinch.d0 > 0) {
          const mid = toViewer((e.touches[0].clientX + e.touches[1].clientX) / 2,
                               (e.touches[0].clientY + e.touches[1].clientY) / 2);
          zoomTo(pinch.s0 * (dist(e.touches[0], e.touches[1]) / pinch.d0), mid);
        }
        return;
      }
      if (!start) return;
      const t = e.touches[0];
      const dx = t.clientX - start.x, dy = t.clientY - start.y;
      if (epubState.zoom.s > 1) {
        // Zoomed in: one finger pans the page instead of turning it.
        if (e.cancelable) e.preventDefault(); mode = "pan"; moved = true;
        epubState.zoom.x += t.clientX - last.x;
        epubState.zoom.y += t.clientY - last.y;
        last = { x: t.clientX, y: t.clientY };
        clampZoom(); applyZoom();
        return;
      }
      // Vertical drag: drive the container from JS. The chapter iframe is
      // non-scrollable (scrolling=no, overflow hidden), and WebKit/iOS does
      // not latch a touch-scroll started inside it to the parent container,
      // so native scrolling (touch-action: pan-y) silently does nothing on
      // iPad even though it works in Chrome. Skipped in marker mode so text
      // selection for highlights keeps working natively.
      if (!epubState.marker && mode !== "swipe" &&
          Math.abs(dy) > slop() && Math.abs(dy) >= Math.abs(dx)) mode = "drag";
      if (mode === "drag") {
        // Strict 1:1 finger tracking, no momentum: the page position is the
        // position at drag engage plus total finger travel since touch
        // start, so a short drag moves a short distance and lifting the
        // finger stops exactly there. (Only when the browser has not
        // claimed the gesture; if it claimed AND is scrolling natively,
        // leave it alone. Claimed-but-not-scrolling still drives by delta.)
        const owned = e.cancelable;
        if (owned) e.preventDefault();
        moved = true;
        const box = epubBox();
        if (box) {
          if (owned) {
            if (!dragging) { dragging = true; dragBaseTop = box.scrollTop; }
            box.scrollTop = dragBaseTop + (start.y - t.clientY);
            dragOwned = true;
          } else if (box.scrollTop !== lastScrollSeen) {
            dragOwned = false;
          } else {
            box.scrollTop -= (t.clientY - last.y);
            dragOwned = true;
          }
          lastScrollSeen = box.scrollTop;
        }
        last = { x: t.clientX, y: t.clientY };
        return;
      }
      // Horizontal drags must not be taken over as scrolls, or touchend
      // never arrives and swipes are dropped.
      if (Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy)) { if (e.cancelable) e.preventDefault(); mode = "swipe"; moved = true; }
    }, { passive: false });

    doc.addEventListener("touchend", (e) => {
      if (!rendition || pdfState) return;
      const wasPinch = mode === "pinch", wasPan = mode === "pan", wasDrag = mode === "drag";
      const didMove = moved;
      const s0 = start;
      start = last = pinch = null; mode = null; moved = false; dragOwned = false; dragging = false;
      if (wasPinch || wasPan || !s0) return;
      const t = e.changedTouches[0];
      const dx = t.clientX - s0.x, dy = t.clientY - s0.y;

      if (inFrame && epubState.marker) {
        const c = contentsOf(doc);
        if (c && selectionRange(doc)) { addEpubHlFrom(c); return; }
      }
      // A drag ended exactly where the finger lifted: no momentum fling,
      // the page stays where the finger put it.
      if (wasDrag) return;
      if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy) * 1.2) { turn(dx < 0 ? 1 : -1); return; }
      // A tap must be short as well as unmoved; a held touch is a
      // selection/long-press, not a tap. The moved flag (set as soon as any
      // drag/pan/swipe engages) is more reliable than end distance alone,
      // because a slow drift-and-return still ends near the start point.
      if (!didMove && Math.abs(dx) < slop() && Math.abs(dy) < slop() && Date.now() - startAt <= TAP_MS) {
        fireTap(t.clientX, t.clientY);
      }
    }, { passive: true });

    doc.addEventListener("touchcancel", () => {
      start = last = pinch = null; mode = null; moved = false; dragOwned = false; dragging = false;
    }, { passive: true });

    // Desktop wheel: forward manually and suppress the native scroll —
    // Chrome otherwise scrolls the ancestor container itself *in
    // addition* to this handler, doubling every wheel notch.
    doc.addEventListener("wheel", (e) => {
      if (!rendition || pdfState || epubState.zoom.s > 1) return;
      const box = epubBox();
      if (!box) return;
      e.preventDefault();
      box.scrollTop += e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY;
    }, { passive: false });

    // Desktop: drag to turn pages, drag-select still marks text. This also
    // doubles as the tap fallback for iOS, which fires compatibility mouse
    // events after a tap whose touchend was cancelled into a scroll or
    // selection gesture; fireTap dedupes against the touchend tap.
    let down = null;
    doc.addEventListener("mousedown", (e) => { down = { x: e.clientX, y: e.clientY, t: Date.now() }; }, { passive: true });
    doc.addEventListener("mouseup", (e) => {
      if (!rendition || pdfState) return;
      if (inFrame && epubState.marker) {
        const c = contentsOf(doc);
        if (c && selectionRange(doc)) { addEpubHlFrom(c); down = null; return; }
      }
      if (!down) return;
      const dx = e.clientX - down.x, dy = e.clientY - down.y, dur = Date.now() - down.t;
      down = null;
      if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy) * 1.2) { turn(dx < 0 ? 1 : -1); return; }
      if (!epubState.marker && Math.abs(dx) < slop() && Math.abs(dy) < slop() && dur <= TAP_MS) {
        fireTap(e.clientX, e.clientY);
      }
    }, { passive: true });
  };

  const addEpubHlFrom = (contents) => {
    if (!epubState || !epubState.marker) return false;
    const range = selectionRange(contents.document);
    if (!range) return false;
    let cfi;
    try { cfi = contents.cfiFromRange(range); } catch (e) { return false; }
    if (!cfi) return false;
    const row = {
      id: "hl-" + (crypto.randomUUID ? crypto.randomUUID() : Date.now() + "-" + Math.random().toString(36).slice(2)),
      bookId: id, kind: "cfi", cfi, color: epubState.color, createdAt: Date.now(),
    };
    epubState.anns.set(row.id, row);
    addEpubAnnotation(row);
    epubState.undo.push({ type: "add", id: row.id, cfi: row.cfi });
    idbPut("highlights", row).catch(() => {});
    $("#hlUndo").disabled = false;
    try { contents.document.getSelection().removeAllRanges(); } catch (e) {}
    if (navigator.vibrate) { try { navigator.vibrate(15); } catch (e) {} }
    return true;
  };

  // Touch layer in the parent document, on top of the chapter iframes.
  // iPadOS (standalone web app included) does not reliably deliver or latch
  // touch gestures that start inside the non-scrollable chapter iframes,
  // which left EPUB unscrollable unless a drag happened to start outside
  // the iframe. Capturing gestures here removes the iframe from the path;
  // the layer hides in marker mode for iframe text selection.
  const epubTouch = document.createElement("div");
  epubTouch.className = "epub-touch";
  epubTouch.setAttribute("aria-hidden", "true");
  viewer.appendChild(epubTouch);
  epubState.touchOverlay = epubTouch;
  bindGestures(epubTouch, false);

  rendition.on("rendered", () => {
    for (const c of rendition.getContents()) {
      applyEpubCss(c.document);
      // Guard on the document, not the Contents wrapper: if epub.js swaps
      // the document under a reused Contents, a wrapper flag would silently
      // leave the new document without gesture listeners.
      const d = c.document;
      if (d && !d.__readerGestures) {
        try { d.__readerGestures = true; bindGestures(d, true); } catch (e) {}
        try { d.documentElement.classList.toggle("reader-select", !!(epubState && epubState.marker)); } catch (e) {}
      }
    }
    applyZoom();
  });

  try {
    await rendition.display(startCfi || undefined);
  } catch (e) {
    // A stale/invalid CFI must never block rendering — fall back to page 1.
    try { await rendition.display(); }
    catch (e2) { $("#viewer").innerHTML = `<div class="loading error">تعذر عرض الكتاب: ${esc(String(e2.message || e2))}</div>`; }
  }

  // Many epubs start with an empty nav page or a blank cover wrapper, which
  // reads as "the book did not open". Step past leading sections that hold
  // neither text nor media, so the first thing shown is real content.
  const showsContent = () => rendition.getContents().some((c) => {
    const body = c.document && c.document.body;
    if (!body) return false;
    return !!body.textContent.trim() || !!body.querySelector("img, image, svg, video, audio, canvas");
  });
  for (let i = 0; i < 3 && !showsContent(); i++) {
    const loc0 = rendition.location;
    if (!loc0 || !loc0.start || loc0.start.index >= book.spine.length - 1) break;
    await rendition.next().catch(() => {});
  }

  try {
    const rows = await loadHighlights(id);
    for (const row of rows) {
      if (row && row.kind === "cfi" && row.cfi) { epubState.anns.set(row.id, row); addEpubAnnotation(row); }
    }
  } catch (e) { /* highlights are optional */ }

  rendition.on("relocated", (loc) => {
    if (!loc || !loc.start) return;
    // In scrolled flow the container's own scroll fraction is the honest
    // progress (the paginated formula from spine position + displayed
    // page stalls well short of 100% because the last section can never
    // become the "start" page). Fall back to that formula if the
    // container has no scroll range yet (book still laying out).
    const box = viewer.querySelector(".epub-container");
    const max = box ? box.scrollHeight - box.clientHeight : 0;
    let pct;
    if (max > 0) {
      pct = Math.min(100, Math.round(Math.max(0, box.scrollTop / max) * 100));
    } else {
      const d = loc.start.displayed || { page: 1, total: 1 };
      const pg = Math.min(d.page || 1, d.total || 1);
      const frac = (loc.start.index + (pg - 1) / Math.max(1, d.total)) / book.spine.length;
      pct = Math.min(100, Math.round(Math.max(0, Math.min(1, frac)) * 100));
    }
    $("#percent").textContent = pct + "%";
    if (!loc.start.cfi) return;
    localStorage.setItem(`pos:${id}`, JSON.stringify({ cfi: loc.start.cfi, percent: pct }));
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      LocalStore.saveProgress(id, loc.start.cfi, pct).catch(() => {});
    }, 800);
  });

  document.onkeyup = (e) => {
    if (pdfState) { pdfTurn(e.key === "ArrowLeft" ? 1 : e.key === "ArrowRight" ? -1 : 0); return; }
    if (!rendition) return;
    if (e.key === "ArrowLeft") rendition.next();
    if (e.key === "ArrowRight") rendition.prev();
  };
}

/* ===== PDF reader (pdf.js, lazy page rendering) ===== */

const PDF_ZOOM_MIN = 0.7, PDF_ZOOM_MAX = 3;
const PDF_STEP_DEFAULT = 85; // % of viewport height per single tap
/* Raster budgets. iOS Safari refuses/discards canvases over 16.7M pixels
   (4096x4096 class limits), so raster scale is capped independently of the
   layout zoom: pages stretch crisply enough and sharpen within the cap
   instead of rendering blank. Retained canvases share one pixel budget. */
const PDF_MAX_CANVAS_PX = 16777216, PDF_MAX_CANVAS_SIDE = 4096;
const PDF_RETAIN_PX = 40000000;
const PDF_PAD_TOP = 10, PDF_PAGE_GAP = 8; // mirrors .pdf-pages/.pdf-page CSS
let pdfState = null;

function viewerClass(pdf) {
  $("#viewer").classList.toggle("pdf", pdf);
  document.body.classList.toggle("pdf-mode", pdf);
  $("#rowSize").hidden = pdf;
  $("#rowLine").hidden = pdf;
  $("#rowFont").hidden = pdf;
  $("#rowStep").hidden = !pdf;
  $("#rowEpubStep").hidden = pdf;
  $("#lockBtn").hidden = !pdf;
  // Markers work in both modes: rects on PDF pages, CFI annotations in EPUB.
  $("#markerBtn").hidden = false;
}

function pdfStep() {
  const v = parseInt(localStorage.getItem("pdfStep")) || PDF_STEP_DEFAULT;
  return Math.min(95, Math.max(40, v));
}

async function openPdf(id, buf) {
  try { await ensurePdfLib(); }
  catch (e) {
    $("#viewer").innerHTML = `<div class="loading error">تعذر تحميل مكتبة pdf.js<br/>${esc(String((e && e.message) || e))}</div>`;
    return;
  }
  viewerClass(true);
  // Absolute URL against the document base: subpath-proof (GitHub Pages
  // project path) and version-matched to the API build. A relative worker
  // that 404s silently demotes pdf.js to a main-thread fake worker, which
  // freezes scrolling — exactly the lag this avoids.
  pdfjsLib.GlobalWorkerOptions.workerSrc = vendorUrl("pdf.worker.min.mjs");
  let doc;
  try { doc = await pdfjsLib.getDocument({ data: buf, canvasMaxAreaInBytes: 67108864 }).promise; }
  catch (e) {
    $("#viewer").innerHTML = `<div class="loading error">تعذر فتح ملف PDF: ${esc(String(e.message || e))}</div>`;
    return;
  }
  const { title } = (await LocalStore.list()).find((b) => b.id === id) || {};
  $("#bookTitle").textContent = title || "";

  let startPage = 1;
  try {
    const p = await LocalStore.getProgress(id);
    if (p && p.cfi && p.cfi.startsWith("page:")) startPage = Math.min(doc.numPages, parseInt(p.cfi.slice(5)) || 1);
  } catch (e) {}

  const viewer = $("#viewer");
  const scroller = document.createElement("div");
  scroller.className = "pdf-pages";
  viewer.innerHTML = "";
  viewer.appendChild(scroller);

  const zoom = Math.min(PDF_ZOOM_MAX, Math.max(PDF_ZOOM_MIN, parseFloat(localStorage.getItem("pdfZoom")) || 1));
  const st = { id, doc, viewer, scroller, wraps: [], ratios: new Array(doc.numPages).fill(null),
               rendered: new Map(), renderedZoom: new Map(), rendering: new Set(),
               tasks: new Map(), queue: [], activeRenders: 0, gen: 0,
               dirty: new Set(), fails: new Map(), off: null, sharpenTimer: null, gestureOff: null,
               tier: new Map(), visibleSet: new Set(), activeFull: 0,
               vel: 0, dir: 1, fling: false, lastTouchAt: 0, lastScrollTop: 0, lastScrollT: 0,
               idleTimer: null, idleExtendedFor: 0,
               zoom, curPage: startPage, observer: null,
               marker: false, color: localStorage.getItem("hlColor") || "yellow",
               hlByPage: new Map(), capture: null, undo: [] };
  pdfState = st;
  renderSettings();
  setLockX(pdfLockX()); // re-apply the saved horizontal-scroll lock (updates the icon)

  for (let i = 1; i <= doc.numPages; i++) {
    const wrap = document.createElement("div");
    wrap.className = "pdf-page";
    wrap.dataset.page = i;
    wrap.innerHTML = `<div class="pdf-ph">${i} / ${doc.numPages}</div><div class="hl-layer"></div>`;
    const permCv = document.createElement("canvas");
    permCv.className = "pdf-canvas";
    permCv.width = permCv.height = 0;
    wrap.insertBefore(permCv, wrap.querySelector(".hl-layer"));
    scroller.appendChild(wrap);
    st.wraps.push(wrap);
  }

  // Capture overlay for marker drawing: with touch-action:none the browser
  // never scrolls while marking, and coordinates stay stable.
  const capture = document.createElement("div");
  capture.className = "hl-capture";
  capture.hidden = true;
  document.body.appendChild(capture);
  st.capture = capture;

  const pageAt = (clientY) => {
    for (let i = 0; i < st.wraps.length; i++) {
      const r = st.wraps[i].getBoundingClientRect();
      if (clientY >= r.top && clientY < r.bottom) return i + 1;
      if (r.top > clientY) break;
    }
    return 0;
  };
  let draw = null;
  const normRect = (d, t) => {
    const left = Math.min(d.x0, t.clientX), right = Math.max(d.x0, t.clientX);
    const top = Math.min(d.y0, t.clientY), bottom = Math.max(d.y0, t.clientY);
    const x = Math.max(0, (left - d.pr.left) / d.pr.width);
    const y = Math.max(0, (top - d.pr.top) / d.pr.height);
    return {
      x, y,
      w: Math.min(1 - x, (right - left) / d.pr.width),
      h: Math.min(1 - y, (bottom - top) / d.pr.height),
    };
  };
  capture.addEventListener("touchstart", (e) => {
    if (!st.marker || e.touches.length !== 1) return;
    const t = e.touches[0];
    const page = pageAt(t.clientY);
    if (!page) return;
    e.preventDefault();
    const pr = st.wraps[page - 1].getBoundingClientRect();
    draw = { page, pr, x0: t.clientX, y0: t.clientY, moved: false, rect: null, el: document.createElement("div") };
    draw.el.className = "hl-rect";
    draw.el.style.background = HL_COLORS[st.color] || HL_COLORS.yellow;
    const layer = st.wraps[page - 1].querySelector(".hl-layer");
    if (layer) layer.appendChild(draw.el);
  }, { passive: false });
  capture.addEventListener("touchmove", (e) => {
    if (!draw) return;
    e.preventDefault();
    const t = e.touches[0];
    if (Math.abs(t.clientX - draw.x0) > 6 || Math.abs(t.clientY - draw.y0) > 6) draw.moved = true;
    const r = normRect(draw, t);
    draw.rect = r;
    draw.el.style.left = (r.x * 100) + "%";
    draw.el.style.top = (r.y * 100) + "%";
    draw.el.style.width = (r.w * 100) + "%";
    draw.el.style.height = (r.h * 100) + "%";
  }, { passive: false });
  capture.addEventListener("touchend", (e) => {
    if (!draw) return;
    e.preventDefault();
    const d = draw; draw = null;
    d.el.remove();
    const t = e.changedTouches[0];
    const px = (t.clientX - d.pr.left) / d.pr.width;
    const py = (t.clientY - d.pr.top) / d.pr.height;
    if (!d.moved) {
      // tap on an existing highlight removes it
      const list = hlList(st, d.page);
      const hit = [...list].reverse().find((h) =>
        px >= h.rect.x && px <= h.rect.x + h.rect.w && py >= h.rect.y && py <= h.rect.y + h.rect.h);
      if (hit) {
        st.hlByPage.set(d.page, list.filter((h) => h.id !== hit.id));
        renderHighlights(st, d.page);
        idbDel("highlights", hit.id).catch(() => {});
        st.undo.push({ type: "delete", hl: hit });
        $("#hlUndo").disabled = false;
        if (navigator.vibrate) { try { navigator.vibrate([10, 40]); } catch (err) {} }
      }
      return;
    }
    const r = d.rect;
    if (!r || r.w < 0.03 || r.h < 0.006) { renderHighlights(st, d.page); return; }
    const hl = {
      id: "hl-" + (crypto.randomUUID ? crypto.randomUUID() : String(Date.now())),
      bookId: st.id, page: d.page, rect: r, color: st.color, createdAt: Date.now(),
    };
    hlList(st, d.page).push(hl);
    renderHighlights(st, d.page);
    idbPut("highlights", hl).catch(() => {});
    st.undo.push({ type: "add", hl });
    $("#hlUndo").disabled = false;
    if (navigator.vibrate) { try { navigator.vibrate(15); } catch (err) {} }
  }, { passive: false });

  loadHighlights(id).then((list) => {
    for (const h of list) hlList(st, h.page).push(h);
    for (const page of st.hlByPage.keys()) renderHighlights(st, page);
  }).catch(() => {});

  st.observer = new IntersectionObserver((entries) => {
    for (const en of entries) {
      if (!en.isIntersecting) continue;
      const no = Number(en.target.dataset.page);
      enqueueRender(no, "low", 3);
    }
  }, { root: viewer, rootMargin: "1200px 0px" });
  st.wraps.forEach((w) => st.observer.observe(w));

  // iOS Safari ignores viewport user-scalable=no and touch-action pinch
  // suppression is unreliable there, so block the native gesture zoom
  // while the PDF reader is open and let our pinch handling own zoom.
  const gestureGuard = (e) => { if (pdfState === st) e.preventDefault(); };
  document.addEventListener("gesturestart", gestureGuard);
  document.addEventListener("gesturechange", gestureGuard);
  st.gestureOff = () => {
    document.removeEventListener("gesturestart", gestureGuard);
    document.removeEventListener("gesturechange", gestureGuard);
  };

  sizePdfPages();
  // Jump to the saved page using cached arithmetic offsets (no layout reads).
  requestAnimationFrame(() => {
    if (pdfState !== st) return;
    if (startPage > 1 && st.off) viewer.scrollTop = Math.max(0, st.off.tops[startPage - 1] - 4);
    snapReadingX();
    pumpAhead();
  });

  // Page aspect ratios are measured during real renders (renderPdfPage)
  // only. The previous background sweep called getPage() for every page
  // and resized the whole document per batch, competing with rendering
  // and causing scroll jank; unvisited pages keep the 1.414 placeholder
  // until they are actually approached.

  // Touch zones: left 37.5% = tap to advance lines / double-tap = next page;
  // right 37.5% = same backwards; middle 25% is a dead zone (used for the
  // long-press popup instead). Any touch that MOVED is a manual drag — the
  // browser's native scroll handles it and no tap action fires, so you can
  // swipe-scroll freely from anywhere on the screen.
  const TAP_SLOP = 12, TAP_MS = 350;
  let tx = 0, ty = 0, tTime = 0, multi = false, pinch = null, pendingPinch = null;
  const tapZone = (clientX) => {
    const x = clientX - viewer.getBoundingClientRect().left, w = viewer.clientWidth;
    return x < w * 0.375 ? 1 : x > w * 0.625 ? -1 : 0; // 1=forward(left, RTL), 0=middle
  };
  const cancelAnim = () => { if (pdfAnim) { cancelAnimationFrame(pdfAnim); pdfAnim = null; } };
  scroller.addEventListener("touchstart", (e) => {
    st.lastTouchAt = Date.now();
    if (e.touches.length === 2) {
      multi = true;
      const [a, b] = [e.touches[0], e.touches[1]];
      const sr = scroller.getBoundingClientRect();
      const mx = (a.clientX + b.clientX) / 2, my = (a.clientY + b.clientY) / 2;
      pinch = { d0: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) || 1,
                z0: st.zoom, mx, my, mx0: mx, my0: my, ax: mx - sr.left, ay: my - sr.top, z: st.zoom };
      scroller.style.transformOrigin = `${pinch.ax}px ${pinch.ay}px`;
      scroller.style.willChange = "transform";
      return;
    }
    if (e.touches.length > 1) { multi = true; return; }
    multi = false;
    pendingPinch = null;
    cancelAnim(); // user grabbed the screen — stop any running tap animation
    tx = e.touches[0].clientX; ty = e.touches[0].clientY; tTime = Date.now();
  }, { passive: true });
  scroller.addEventListener("touchmove", (e) => {
    if (pinch && e.touches.length === 2) {
      if (e.cancelable) e.preventDefault();
      const [a, b] = [e.touches[0], e.touches[1]];
      const d = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) || 1;
      pinch.z = Math.min(PDF_ZOOM_MAX, Math.max(PDF_ZOOM_MIN, pinch.z0 * d / pinch.d0));
      // Track the moving midpoint: translate the preview by the midpoint
      // travel so content stays under the fingers during the gesture
      // instead of sliding (the old scale-only preview pinned the start
      // point and drifted by (s-1)*travel).
      pinch.mx = (a.clientX + b.clientX) / 2;
      pinch.my = (a.clientY + b.clientY) / 2;
      scroller.style.transform = `translate(${pinch.mx - pinch.mx0}px, ${pinch.my - pinch.my0}px) scale(${pinch.z / pinch.z0})`;
      return;
    }
  }, { passive: false });
  // While locked, cancel horizontal-dominant swipes before the browser pans —
  // otherwise a fast fling drags the page sideways for a frame and the pin
  // snaps it back (visible jerk).
  scroller.addEventListener("touchmove", (e) => {
    if (!st.viewer.classList.contains("lock-x") || e.touches.length !== 1) return;
    const dx = Math.abs(e.touches[0].clientX - tx), dy = Math.abs(e.touches[0].clientY - ty);
    if (dx > 8 && dx > dy && e.cancelable) e.preventDefault();
  }, { passive: false });
  scroller.addEventListener("contextmenu", (e) => e.preventDefault());
  let lastTap = { t: 0, side: 0, timer: null };
  const clearPinchPreview = () => {
    scroller.style.transform = "";
    scroller.style.transformOrigin = "";
    scroller.style.willChange = "";
  };
  scroller.addEventListener("touchcancel", () => {
    // Safari can cancel the gesture (native zoom/scroll takeover). Drop
    // the preview without committing instead of leaving stuck transforms.
    if (pinch) { clearPinchPreview(); pinch = null; }
    pendingPinch = null;
    multi = false;
  }, { passive: true });
  scroller.addEventListener("touchend", (e) => {
    if (pinch && e.touches.length === 1) {
      // One finger lifted. Browsers fire one touchend per finger, so this
      // is usually just release sequencing: stash the pinch as pending and
      // hand the remaining finger to normal panning from its position. If
      // it lifts again without really panning, the pending zoom commits
      // below; a real one-finger pan discards it.
      pendingPinch = pinch;
      clearPinchPreview();
      pinch = null; multi = false;
      const t = e.touches[0];
      tx = t.clientX; ty = t.clientY; tTime = Date.now();
      return;
    }
    if (pinch && e.touches.length === 0) {
      // pinch released: commit the final zoom at the final midpoint
      clearPinchPreview();
      const p = pinch; pinch = null;
      commitZoom(p.z, p.mx, p.my, p.z0, { ox: p.ax, oy: p.ay, dx: p.mx - p.mx0, dy: p.my - p.my0 });
      return;
    }
    if (pendingPinch && e.touches.length === 0) {
      const p = pendingPinch; pendingPinch = null;
      const t = e.changedTouches[0];
      if (Math.hypot(t.clientX - tx, t.clientY - ty) < 40) {
        commitZoom(p.z, p.mx, p.my, p.z0, { ox: p.ax, oy: p.ay, dx: p.mx - p.mx0, dy: p.my - p.my0 });
        return;
      }
      // otherwise the remaining finger really panned: drop the stale zoom
    }
    if (multi) return;
    const t = e.changedTouches[0];
    const dx = t.clientX - tx, dy = t.clientY - ty;
    // moved (drag/swipe) or held too long → not a tap, native scroll already handled it
    if (Math.abs(dx) > TAP_SLOP || Math.abs(dy) > TAP_SLOP || Date.now() - tTime > TAP_MS) return;
    const side = tapZone(t.clientX);
    const now = Date.now();
    if (!side) {
      // middle: single tap hides/shows the bars (immersive reading)
      clearTimeout(lastTap.timer);
      lastTap = { t: 0, side: 0, timer: null };
      if (navigator.vibrate) { try { navigator.vibrate(20); } catch (e) {} }
      toggleImmersive();
      return;
    }
    if (lastTap.side === side && now - lastTap.t < 300) {
      clearTimeout(lastTap.timer);
      lastTap = { t: 0, side: 0, timer: null };
      pdfTurn(side);
      return;
    }
    clearTimeout(lastTap.timer);
    lastTap = {
      t: now, side,
      timer: setTimeout(() => {
        lastTap = { t: 0, side: 0, timer: null };
        animateScroll(viewer.scrollTop + viewer.clientHeight * (pdfStep() / 100) * side);
      }, 270),
    };
  }, { passive: true });

  let scrollRaf = null;
  viewer.addEventListener("scroll", () => {
    if (scrollRaf) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = null;
      if (!pdfState || pdfState !== st) return;
      if (st.viewer.classList.contains("lock-x") && viewer.scrollLeft !== 0) {
        viewer.scrollLeft = 0; // no horizontal range exists while locked
      }
      const nowT = performance.now();
      if (st.lastScrollT) {
        const dtMs = nowT - st.lastScrollT;
        if (dtMs > 0) {
          const instV = Math.abs(viewer.scrollTop - st.lastScrollTop) / dtMs;
          st.vel = st.vel * 0.65 + instV * 0.35;
          if (viewer.scrollTop > st.lastScrollTop) st.dir = 1;
          else if (viewer.scrollTop < st.lastScrollTop) st.dir = -1;
        }
      }
      st.lastScrollTop = viewer.scrollTop;
      st.lastScrollT = nowT;
      const vps = Math.max(1, viewer.clientHeight) / 1000; // px per ms per viewport/s
      if (!st.fling && st.vel > 1.5 * vps) st.fling = true;
      else if (st.fling && st.vel < 0.5 * vps) st.fling = false;
      updateVisibleSet(st);
      const mid = viewer.scrollTop + viewer.clientHeight / 2;
      let no = st.curPage;
      // Binary search over cached arithmetic offsets: zero layout reads
      // per scroll frame (the old offsetTop loop forced synchronous
      // layouts for every page on every frame).
      const off = st.off || (st.off = pageOffsets(st));
      let lo = 0, hi = off.tops.length - 1;
      while (lo <= hi) {
        const m = (lo + hi) >> 1;
        if (mid < off.tops[m]) hi = m - 1;
        else if (mid >= off.tops[m] + off.heights[m]) lo = m + 1;
        else { no = m + 1; break; }
      }
      if (no === st.curPage && lo > hi) no = Math.min(st.doc.numPages, Math.max(1, hi + 1));
      // Sharpening is debounced to scroll end instead of forcing renders
      // on every scroll frame while any page is dirty.
      if (st.dirty.size) scheduleSharpen(st);
      if (no !== st.curPage) {
        st.curPage = no;
        evictPdfCanvases();
        scheduleSharpen(st);
        $("#percent").textContent = `${no} / ${st.doc.numPages}`;
        clearTimeout(saveTimer);
        saveTimer = setTimeout(() => {
          LocalStore.saveProgress(st.id, `page:${no}`, Math.round((no / st.doc.numPages) * 100)).catch(() => {});
        }, 800);
      }
    });
  }, { passive: true });

  $("#percent").textContent = `${startPage} / ${doc.numPages}`;
}

/* Page geometry is computed arithmetically from cached ratios, the
   scroller padding, and the per-page bottom margin — no offsetTop reads,
   so resizing and scroll handling never force synchronous layouts. */
function pageOffsets(st) {
  const w = st.viewer.clientWidth * st.zoom;
  const tops = new Array(st.wraps.length), heights = new Array(st.wraps.length);
  let y = PDF_PAD_TOP;
  for (let i = 0; i < st.wraps.length; i++) {
    const h = Math.round(w * (st.ratios[i] || 1.414));
    tops[i] = y; heights[i] = h; y += h + PDF_PAGE_GAP;
  }
  return { tops, heights, width: w };
}

/* Set one wrap's size, compensating scrollTop (from cached offsets) when
   a page above the viewport changes height. */
function setWrapSize(wrap, wCss, hCss) {
  const st = pdfState; if (!st) { wrap.style.height = hCss + "px"; return; }
  const i = Number(wrap.dataset.page) - 1;
  const off = st.off || (st.off = pageOffsets(st));
  if (i >= 0 && i < off.tops.length) {
    const oldH = off.heights[i];
    if (off.tops[i] < st.viewer.scrollTop && Math.abs(oldH - hCss) > 1) {
      st.viewer.scrollTop += hCss - oldH;
    }
    const d = hCss - oldH;
    off.heights[i] = hCss;
    if (d) for (let j = i + 1; j < off.tops.length; j++) off.tops[j] += d;
  }
  wrap.style.width = wCss + "px";
  wrap.style.height = hCss + "px";
}

function sizePdfPages() {
  const st = pdfState; if (!st) return;
  const off = pageOffsets(st);
  st.off = off;
  const w = off.width;
  for (let i = 0; i < st.wraps.length; i++) {
    st.wraps[i].style.width = w + "px";
    st.wraps[i].style.height = off.heights[i] + "px";
  }
}

function ensurePlaceholder(wrap, no, total) {
  const cv = wrap.querySelector("canvas.pdf-canvas");
  if ((cv && cv.width > 0) || wrap.querySelector(".pdf-ph")) return;
  const ph = document.createElement("div");
  ph.className = "pdf-ph";
  ph.textContent = `${no} / ${total}`;
  wrap.insertBefore(ph, wrap.firstChild);
}

/* Retention is directional (reading flows one way): full pages are kept
   for cur-2..cur+5 when moving down (mirrored when moving up), low pages
   for +/-12, visible pages always, all under the PDF_RETAIN_PX backing
   budget. Eviction zeroes the permanent canvas backing store (WebKit
   requires that to release memory) and shows the placeholder again. */
function evictPdfCanvases() {
  const st = pdfState; if (!st || !st.rendered.size) return;
  const dir = st.dir >= 0 ? 1 : -1;
  const lo = dir > 0 ? st.curPage - 2 : st.curPage - 5;
  const hi = dir > 0 ? st.curPage + 5 : st.curPage + 2;
  let total = 0;
  for (const c of st.rendered.values()) total += c.width * c.height;
  const farthestFirst = [...st.rendered.entries()]
    .sort((a, b) => Math.abs(b[0] - st.curPage) - Math.abs(a[0] - st.curPage));
  for (const [n, c] of farthestFirst) {
    if (st.visibleSet && st.visibleSet.has(n)) continue;
    const tier = st.tier.get(n);
    const px = c.width * c.height;
    if (total <= PDF_RETAIN_PX && px > 0) {
      if (tier === "full" && n >= lo && n <= hi) continue;
      if (tier === "low" && Math.abs(n - st.curPage) <= 8) continue;
    }
    try { const t = st.tasks.get(n); if (t) t.cancel(); } catch (e) {}
    c.width = c.height = 0;
    st.rendered.delete(n);
    st.renderedZoom.delete(n);
    st.tier.delete(n);
    total -= px;
    const wrap = st.wraps[n - 1];
    if (wrap) ensurePlaceholder(wrap, n, st.doc.numPages);
  }
}

/* Tiered priority queue. Priorities (lower runs first):
     0 visible full, 1 visible low (fling), 2 directional full cur+1..+3,
     3 directional low cur+4..+8 and observer prefetch, 4 opposite low,
     5/6 idle extension. Low renders rasterize at 0.35x and are upgraded
     in place when reached. At most 2 concurrent renders share the one
     pdf.js worker; during a fling full renders are capped at 1 so the
     fast low pages land first. Stale/out-of-window jobs drop at dequeue. */
function enqueueRender(no, tier, prio) {
  const st = pdfState; if (!st) return;
  if (no < 1 || no > st.doc.numPages) return;
  tier = tier === "low" ? "low" : "full";
  prio = prio == null ? 2 : prio;
  if (st.rendering.has(no)) return;
  const curTier = st.tier.get(no);
  if (!st.dirty.has(no)) {
    if (tier === "low" && (curTier === "low" || curTier === "full")) return;
    if (tier === "full" && curTier === "full") return;
  }
  const qi = st.queue.findIndex((q) => q.no === no);
  if (qi >= 0) {
    // A queued full job always beats a low one; a low job is upgraded in
    // place when a full render is requested for the same page.
    if (tier === "low" || st.queue[qi].tier === "full") return;
    st.queue.splice(qi, 1);
  }
  st.queue.push({ no, tier, prio, gen: st.gen });
  pumpRenderQueue();
}
function pumpRenderQueue() {
  const st = pdfState; if (!st) return;
  while (st.queue.length && st.activeRenders < 2) {
    st.queue.sort((a, b) => (a.prio - b.prio) || (Math.abs(a.no - st.curPage) - Math.abs(b.no - st.curPage)));
    const job = st.queue[0];
    if (st.fling && job.tier === "full" && st.activeFull >= 1) break;
    st.queue.shift();
    if (job.gen !== st.gen) continue;
    const vis = st.visibleSet && st.visibleSet.has(job.no);
    if (!vis) {
      if (job.tier === "full") {
        const lo = st.dir >= 0 ? st.curPage - 2 : st.curPage - 5;
        const hi = st.dir >= 0 ? st.curPage + 5 : st.curPage + 2;
        if (job.no < lo || job.no > hi) continue;
      } else if (Math.abs(job.no - st.curPage) > 8) continue;
    }
    st.activeRenders++;
    if (job.tier === "full") st.activeFull++;
    renderPdfPage(job.no, job.tier).catch(() => {}).finally(() => {
      st.activeRenders--;
      if (job.tier === "full") st.activeFull--;
      evictPdfCanvases();
      pumpRenderQueue();
    });
  }
}

/* Pages intersecting the viewport, from cached arithmetic offsets only. */
function visibleRange(st) {
  const v = st.viewer;
  const off = st.off || (st.off = pageOffsets(st));
  const top = v.scrollTop, bot = top + v.clientHeight;
  let first = -1, last = -1;
  for (let i = 0; i < off.tops.length; i++) {
    if (off.tops[i] < bot && off.tops[i] + off.heights[i] > top) {
      if (first < 0) first = i + 1;
      last = i + 1;
    }
    if (first >= 0 && off.tops[i] >= bot) break;
  }
  if (first < 0) { first = last = st.curPage; }
  return { first, last };
}
function updateVisibleSet(st) {
  const { first, last } = visibleRange(st);
  st.visibleSet = new Set();
  for (let n = first; n <= last; n++) st.visibleSet.add(n);
}

/* Settle-time pipeline: on scroll/zoom settle, queue visible pages at
   full sharpness, the next pages in the reading direction at full, then
   a short low-res tail and a few pages back. While flinging, only low
   pages are queued so something readable lands immediately wherever the
   scroll stops; the settle pass upgrades them to full. */
function pumpAhead() {
  const st = pdfState; if (!st) return;
  updateVisibleSet(st);
  const cur = st.curPage, dir = st.dir >= 0 ? 1 : -1;
  if (st.fling) {
    for (const n of st.visibleSet) enqueueRender(n, "low", 1);
    enqueueRender(cur + dir, "low", 2);
    enqueueRender(cur + dir * 2, "low", 2);
    return;
  }
  for (const n of st.visibleSet) enqueueRender(n, "full", 0);
  for (let k = 1; k <= 3; k++) enqueueRender(cur + dir * k, "full", 2);
  for (let k = 4; k <= 6; k++) enqueueRender(cur + dir * k, "low", 3);
  for (let k = 1; k <= 2; k++) enqueueRender(cur - dir * k, "low", 4);
}

/* Idle (500ms without touch, queue drained): extend the ready window
   further ahead so a steady reader never outruns the renderer. */
function idleExtend() {
  const st = pdfState; if (!st || st.fling) return;
  if (st.idleExtendedFor === st.curPage) return;
  st.idleExtendedFor = st.curPage;
  const cur = st.curPage, dir = st.dir >= 0 ? 1 : -1;
  enqueueRender(cur + dir * 4, "full", 5);
  enqueueRender(cur + dir * 5, "full", 5);
  for (let k = 6; k <= 8; k++) enqueueRender(cur + dir * k, "low", 6);
  for (let k = 3; k <= 8; k++) enqueueRender(cur - dir * k, "low", 6);
}

/* Debounced settle (150ms): evict, run the priority pipeline, then arm
   the idle extension. Re-arms itself while work is still draining. */
function scheduleSharpen(st) {
  if (!st || pdfState !== st) return;
  if (st.sharpenTimer) clearTimeout(st.sharpenTimer);
  if (st.idleTimer) clearTimeout(st.idleTimer);
  st.sharpenTimer = setTimeout(() => {
    st.sharpenTimer = null;
    if (pdfState !== st) return;
    updateVisibleSet(st);
    evictPdfCanvases();
    pumpAhead();
    st.idleTimer = setTimeout(() => {
      st.idleTimer = null;
      if (pdfState !== st || st.fling) return;
      if (st.queue.length || st.activeRenders) { scheduleSharpen(st); return; }
      if (Date.now() - (st.lastTouchAt || 0) < 500) { scheduleSharpen(st); return; }
      idleExtend();
    }, 500);
  }, 150);
}

async function renderPdfPage(no, tier) {
  const st = pdfState;
  if (!st || st.rendering.has(no) || no < 1 || no > st.doc.numPages) return;
  tier = tier === "low" ? "low" : "full";
  const curTier = st.tier.get(no);
  if (!st.dirty.has(no)) {
    if (tier === "low" && (curTier === "low" || curTier === "full")) return;
    if (tier === "full" && curTier === "full") return;
  }
  const gen = st.gen, zoomAtStart = st.zoom;
  st.rendering.add(no);
  let task = null, page = null, temp = null;
  try {
    page = await st.doc.getPage(no);
    if (pdfState !== st || st.gen !== gen) return;
    const vp1 = page.getViewport({ scale: 1 });
    const ratio = vp1.height / vp1.width;
    st.ratios[no - 1] = ratio;
    const cssW = st.viewer.clientWidth;
    setWrapSize(st.wraps[no - 1], Math.round(cssW * st.zoom), Math.round(cssW * st.zoom * ratio));
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    let scale = st.zoom * dpr * (cssW / vp1.width);
    let vw = vp1.width * scale, vh = vp1.height * scale;
    // Cap raster size for iOS canvas limits: shrink uniformly until the
    // canvas fits side and area ceilings. CSS stretches it to the page
    // box, so overshoot is blur, never a blank/discarded canvas.
    const cap = Math.min(
      PDF_MAX_CANVAS_SIDE / Math.max(1, vw),
      PDF_MAX_CANVAS_SIDE / Math.max(1, vh),
      Math.sqrt(PDF_MAX_CANVAS_PX / Math.max(1, vw * vh)));
    if (cap < 1) scale *= cap;
    if (tier === "low") scale *= 0.35;
    const vp = page.getViewport({ scale });
    // Render into a throwaway canvas, then blit into the wrap's permanent
    // canvas (resizing it only when the target size differs, with the
    // draw in the same task so no blank flash is painted). The permanent
    // canvas under the highlight layer means installs never churn the DOM.
    const tw = Math.max(1, Math.floor(vp.width)), th = Math.max(1, Math.floor(vp.height));
    // pdf.js >= 5 paints an OffscreenCanvas inside its renderer worker,
    // keeping the main thread free for scrolling (3.11 executed every
    // paint operation here, in chunks, under the reader's finger).
    // Engines without OffscreenCanvas fall back to a DOM canvas.
    temp = typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(tw, th) : null;
    if (!temp) { temp = document.createElement("canvas"); temp.width = tw; temp.height = th; }
    const prev = st.tasks.get(no);
    if (prev) { try { prev.cancel(); } catch (e) {} }
    task = page.render({ canvas: temp, viewport: vp });
    st.tasks.set(no, task);
    await task.promise;
    if (pdfState !== st || st.gen !== gen || st.zoom !== zoomAtStart) return; // stale render: discard
    const wrap = st.wraps[no - 1];
    if (!wrap) return;
    const phEl = wrap.querySelector(".pdf-ph");
    if (phEl) phEl.remove();
    let canvas = wrap.querySelector("canvas.pdf-canvas");
    if (!canvas) {
      canvas = document.createElement("canvas");
      canvas.className = "pdf-canvas";
      const layer0 = wrap.querySelector(".hl-layer");
      if (layer0) wrap.insertBefore(canvas, layer0); else wrap.appendChild(canvas);
    }
    if (canvas.width !== temp.width || canvas.height !== temp.height) {
      canvas.width = temp.width;
      canvas.height = temp.height;
    }
    canvas.getContext("2d").drawImage(temp, 0, 0);
    st.rendered.set(no, canvas);
    st.tier.set(no, tier);
    if (tier === "full") {
      st.dirty.delete(no);
      st.renderedZoom.set(no, st.zoom);
    }
    st.fails.delete(no);
    evictPdfCanvases();
  } catch (e) {
    if (e && (e.name === "RenderingCancelledException" || /RenderingCancelled/i.test(String(e.message || "")))) return;
    // Back off failed renders instead of retrying on every scroll frame:
    // after two failures keep the stretched canvas and stop marking dirty.
    const f = (st.fails.get(no) || 0) + 1;
    st.fails.set(no, f);
    if (f >= 2 && tier === "full") st.dirty.delete(no);
  } finally {
    st.rendering.delete(no);
    if (task && st.tasks.get(no) === task) st.tasks.delete(no);
    if (temp) { temp.width = temp.height = 0; }
  }
}

/* Eased vertical scroll for tap actions (~420ms ease-in-out cubic).
   Cancelled by any new touch on the screen (see touchstart handler). */
let pdfAnim = null;
function animateScroll(target) {
  const st = pdfState; if (!st) return;
  const v = st.viewer;
  const max = v.scrollHeight - v.clientHeight;
  target = Math.max(0, Math.min(max, target));
  if (pdfAnim) cancelAnimationFrame(pdfAnim);
  const start = v.scrollTop, dist = target - start, dur = 420, t0 = performance.now();
  const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
  const step = (now) => {
    if (pdfState !== st) { pdfAnim = null; return; }
    const k = Math.min(1, (now - t0) / dur);
    v.scrollTop = start + dist * ease(k);
    pdfAnim = k < 1 ? requestAnimationFrame(step) : null;
  };
  pdfAnim = requestAnimationFrame(step);
}

function pdfTurn(dir) {
  const st = pdfState; if (!st || !dir) return;
  const idx = st.curPage - 1 + dir;
  const target = st.wraps[idx];
  if (target) {
    snapReadingX();
    const off = st.off || (st.off = pageOffsets(st));
    animateScroll((off.tops[idx] != null ? off.tops[idx] : target.offsetTop) - 4);
  }
}

/* Horizontal scroll lock: long-press the middle of the screen → popup. */
function pdfLockX() { return localStorage.getItem("pdfLockX") === "1"; }
function setLockX(on) {
  const st = pdfState; if (!st) return;
  const v = st.viewer;
  if (on && !v.classList.contains("lock-x")) {
    // Capture the position, then remove the horizontal scroll range entirely
    // and keep the view identical by offsetting the page content instead.
    st.lockSavedX = v.scrollLeft;
    st.scroller.style.marginLeft = -st.lockSavedX + "px";
    v.scrollLeft = 0;
    v.classList.add("lock-x");
  } else if (!on && v.classList.contains("lock-x")) {
    // restore geometry first (the browser auto-adjusts scrollLeft when the
    // offset is removed), then re-apply the saved position
    v.classList.remove("lock-x");
    st.scroller.style.marginLeft = "";
    v.scrollLeft = st.lockSavedX || 0;
  }
  if (on) localStorage.setItem("pdfLockX", "1");
  else localStorage.setItem("pdfLockX", "");
  $("#lockBtn").textContent = on ? "🔒" : "🔓";
}
$("#lockBtn").addEventListener("click", () => setLockX(!pdfLockX()));

/* Immersive reading: long-press the middle to hide/show the bars. */
function toggleImmersive() {
  $("#reader").classList.toggle("immersive");
}

/* Zoomed pages overflow horizontally; Arabic reads from the right edge, so
   start (and page turns) pinned to the rightmost position. */
function snapReadingX() {
  const st = pdfState; if (!st || st.viewer.classList.contains("lock-x")) return;
  const target = st.viewer.scrollWidth - st.viewer.clientWidth;
  if (st.viewer.scrollLeft !== target) st.viewer.scrollLeft = target;
}

/* Commit a new zoom level (pinch release), keeping the content under the
   anchor point in place. The anchor is captured as (page, fractionX,
   fractionY) from cached offsets BEFORE resizing, then restored from the
   new offsets after — margins, padding, and still-approximate placeholder
   ratios therefore cannot drift the anchor (the old whole-layout scale
   math drifted ~164px by page 10 at 3x). z0 = zoom before the gesture. */
function commitZoom(z2, anchorX, anchorY, z0, origin) {
  const st = pdfState; if (!st) return;
  const v = st.viewer, vr = v.getBoundingClientRect();
  z2 = Math.min(PDF_ZOOM_MAX, Math.max(PDF_ZOOM_MIN, z2));
  if (Math.abs(z2 - z0) < 0.005) { st.zoom = z2; return; }
  const ax = anchorX - vr.left, ay = anchorY - vr.top;
  const locked = v.classList.contains("lock-x");
  const off = st.off || (st.off = pageOffsets(st));
  // Content point under the final midpoint. With a pinch preview active
  // (origin = transform origin in content coords + midpoint travel), solve
  // through the preview transform: screen = (O - scroll) + (C - O)*s + d.
  // Without it (dx=dy=0 or no preview) this reduces to scroll + anchor.
  const s = z2 / z0;
  const offX = locked ? (st.lockSavedX || 0) : v.scrollLeft;
  const contentX = origin ? origin.ox + (ax + offX - origin.dx - origin.ox) / s : offX + ax;
  const contentY = origin ? origin.oy + (ay + v.scrollTop - origin.dy - origin.oy) / s : v.scrollTop + ay;
  let pi = st.curPage - 1;
  for (let i = 0; i < off.tops.length; i++) {
    if (contentY >= off.tops[i] && contentY < off.tops[i] + off.heights[i]) { pi = i; break; }
    if (off.tops[i] > contentY) { pi = Math.max(0, i - 1); break; }
    pi = i;
  }
  const fracY = off.heights[pi] ? Math.min(1, Math.max(0, (contentY - off.tops[pi]) / off.heights[pi])) : 0;
  const wrapW0 = v.clientWidth * st.zoom;
  const wrapL0 = wrapW0 < v.clientWidth ? (v.clientWidth - wrapW0) / 2 : 0;
  const fracX = wrapW0 ? Math.min(1, Math.max(0, (contentX - wrapL0) / wrapW0)) : 0;
  // Invalidate in-flight and queued renders: they rasterized at the old
  // zoom and must not install over the resized wraps.
  st.gen++;
  for (const t of st.tasks.values()) { try { t.cancel(); } catch (e) {} }
  st.tasks.clear();
  st.queue.length = 0;
  st.zoom = z2;
  localStorage.setItem("pdfZoom", String(z2));
  // Existing canvases stretch with their page boxes (CSS 100%): the new zoom
  // appears instantly, then visible pages sharpen at the new resolution.
  st.dirty = new Set(st.rendered.keys());
  for (const n of st.rendered.keys()) st.tier.set(n, "low");
  sizePdfPages();
  const off2 = st.off;
  const wrapW2 = v.clientWidth * z2;
  const wrapL2 = wrapW2 < v.clientWidth ? (v.clientWidth - wrapW2) / 2 : 0;
  v.scrollTop = Math.max(0, off2.tops[pi] + fracY * off2.heights[pi] - ay);
  if (locked) {
    const newSaved = Math.max(0, wrapL2 + fracX * wrapW2 - ax);
    st.lockSavedX = newSaved;
    st.scroller.style.marginLeft = -newSaved + "px";
    v.scrollLeft = 0;
  } else {
    v.scrollLeft = Math.max(0, wrapL2 + fracX * wrapW2 - ax);
  }
  renderVisiblePdf(1);
}

/* Queue sharpening renders around the reading position: pages that are
   dirty (stretched after a zoom) or not yet rendered. */
function renderVisiblePdf(extra) {
  pumpAhead();
}

$("#backBtn").addEventListener("click", () => {
  if (pdfState) {
    const st = pdfState;
    st.gen++;
    for (const t of st.tasks.values()) { try { t.cancel(); } catch (e) {} }
    st.tasks.clear();
    st.queue.length = 0;
    if (st.sharpenTimer) clearTimeout(st.sharpenTimer);
    if (st.idleTimer) clearTimeout(st.idleTimer);
    if (st.observer) st.observer.disconnect();
    if (st.gestureOff) st.gestureOff();
    if (st.capture) st.capture.remove();
    for (const c of st.rendered.values()) { c.width = c.height = 0; }
    st.rendered.clear();
    const doc = st.doc;
    pdfState = null;
    // Release the pdf.js document/worker resources instead of leaking them
    // across books (the old close path left renders running on a dead view).
    if (doc && doc.destroy) doc.destroy().catch(() => {});
    st.viewer.innerHTML = "";
  }
  $("#hlBar").hidden = true;
  $("#markerBtn").classList.remove("active");
  if (rendition) { rendition.destroy(); rendition = null; }
  book = null; currentBookId = null; epubState = null;
  viewerClass(false);
  $("#reader").classList.remove("immersive");
  $("#reader").hidden = true;
  $("#settingsSheet").hidden = true;
  $("#library").hidden = false;
  renderLibrary();
});

$("#settingsBtn").addEventListener("click", () => {
  const sheet = $("#settingsSheet");
  sheet.hidden = !sheet.hidden;
});

/* Swipe the settings sheet down to dismiss it. */
(() => {
  const sheet = $("#settingsSheet");
  let startY = null;
  sheet.addEventListener("touchstart", (e) => {
    if (e.target.closest("button")) { startY = null; return; }
    startY = e.touches[0].clientY;
    sheet.classList.add("dragging");
  }, { passive: true });
  sheet.addEventListener("touchmove", (e) => {
    if (startY == null) return;
    const dy = Math.max(0, e.touches[0].clientY - startY);
    sheet.style.transform = `translateY(${dy}px)`;
  }, { passive: true });
  const finish = (clientY) => {
    if (startY == null) return;
    const dy = clientY - startY;
    startY = null;
    sheet.classList.remove("dragging");
    sheet.style.transform = "";
    if (dy > 120) sheet.hidden = true; // flicked far enough down → close
  };
  sheet.addEventListener("touchend", (e) => finish(e.changedTouches[0].clientY), { passive: true });
  sheet.addEventListener("touchcancel", () => finish(startY ?? 0), { passive: true });
})();
$("#settingsSheet").addEventListener("click", (e) => {
  if (e.target === $("#settingsSheet")) $("#settingsSheet").hidden = true;
});

/* ===== Boot ===== */
$("#ver").textContent = APP_VERSION;
loadSettings().then(renderLibrary).catch((e) => {
  $("#bookList").innerHTML = `<div class="empty">تعذر تحميل المكتبة<br/>${esc(String(e.message || e))}</div>`;
});
