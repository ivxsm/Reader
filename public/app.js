/* Offline-first Arabic reader. Library, progress, highlights and settings
   are persisted on this device only (IndexedDB + localStorage). */
const $ = (s) => document.querySelector(s);
/* Single asset version: index.html sets window.__READER_V__ before app.js
   runs; sw.js derives its cache name from the ?v= on its own script URL. */
const APP_VERSION = "v" + (window.__READER_V__ || "44");

const FONTS = {
  amiri: "'Amiri', serif",
  naskh: "'Noto Naskh Arabic', serif",
  tajawal: "'Tajawal', sans-serif",
  kufi: "'Reem Kufi', sans-serif",
  thmanyah: "'Thmanyah Serif Display', 'Amiri', serif",
  system: "-apple-system, 'SF Arabic', sans-serif",
};
const THEMES = {
  light: { body: { background: "#f4f2ec", color: "#20231f" } },
  sepia: { body: { background: "#f4ecd8", color: "#3b2f22" } },
  dark: { body: { background: "#121513", color: "#e8e6de" } },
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
// pdf.js 6 ships ESM only (no classic-script global), so the legacy ESM build
// is loaded with a dynamic import. Preview branch: painting stays on the main
// thread via isOffscreenCanvasSupported:false, i.e. the 3.x rendering model.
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
    let progress = [];
    try { progress = await idbAll("progress"); } catch (e) { /* progress is optional */ }
    const pct = new Map(progress.map((p) => [p.bookId, p.percent || 0]));
    return rows.sort((a, b) => b.addedAt - a.addedAt)
      .map((b) => ({
        id: b.id, title: b.title, size: b.size,
        author: b.author || "", cover: b.cover || "",
        addedAt: b.addedAt, percent: pct.get(b.id) || 0,
      }));
  },
  async blob(id) {
    const row = await idbGet("books", id);
    if (!row) throw new Error("الكتاب غير موجود في المكتبة المحلية");
    return row.blob.arrayBuffer();
  },
  async add(file, title, author) {
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    const id = "local-" + (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(36).slice(2));
    try {
      await idbPut("books", {
        id, title, author: author || "", size: file.size, blob: file,
        cover: "", addedAt: Date.now(),
      });
    } catch (e) {
      const q = e && (e.name === "QuotaExceededError" || /quota/i.test(String(e.message)));
      throw new Error(q ? "لا توجد مساحة كافية على الجهاز لهذا الملف" : String(e.message || e));
    }
    return id;
  },
  /* Patch any editable metadata (title, author, cover) while keeping the file. */
  async update(id, patch) {
    const row = await idbGet("books", id);
    if (!row) throw new Error("الكتاب غير موجود في المكتبة المحلية");
    for (const k of ["title", "author", "cover"]) {
      if (Object.prototype.hasOwnProperty.call(patch, k)) row[k] = patch[k];
    }
    await idbPut("books", row);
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

const HL_COLOR_NAMES = ["yellow", "green", "pink", "blue", "orange", "purple"];
const HL_COLORS = {
  yellow: "rgba(217,180,91,.42)",
  green: "rgba(120,169,141,.40)",
  pink: "rgba(207,135,148,.38)",
  blue: "rgba(115,153,196,.38)",
  orange: "rgba(213,154,98,.40)",
  purple: "rgba(165,139,196,.38)",
};
const HL_COLORS_DARK = {
  yellow: "rgba(230,190,100,.44)",
  green: "rgba(128,180,150,.42)",
  pink: "rgba(216,145,158,.42)",
  blue: "rgba(125,165,210,.42)",
  orange: "rgba(222,165,110,.44)",
  purple: "rgba(178,150,210,.42)",
};

/* Shared by EPUB annotations and the toolbar's visual color dots. */
const EPUB_HL_FILL = {
  yellow: "#d9b45b", green: "#78a98d", pink: "#cf8794",
  blue: "#7399c4", orange: "#d59a62", purple: "#a58bc4",
};

function hlFill(color) {
  const palette = settings.theme === "dark" ? HL_COLORS_DARK : HL_COLORS;
  return palette[color] || palette.yellow;
}

function epubHlOptions(color) {
  const dark = settings.theme === "dark";
  return {
    fill: EPUB_HL_FILL[color] || EPUB_HL_FILL.yellow,
    "fill-opacity": dark ? "0.40" : "0.36",
    "mix-blend-mode": dark ? "screen" : "multiply",
  };
}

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
      row.cfi, { id: row.id },
      // Clicking a mark with the eraser on removes it (see toggleEraser).
      () => { if (epubState && epubState.erasing) removeEpubHl(row); },
      "epub-hl",
      epubHlOptions(row.color)
    );
  } catch (e) { /* a stale CFI must never break the page */ }
}

function refreshEpubHighlightTheme() {
  const st = epubState;
  if (!st || !rendition) return;
  for (const row of [...st.anns.values()]) {
    try { rendition.annotations.remove(row.cfi, "highlight"); } catch (e) {}
    addEpubAnnotation(row);
  }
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
    d.style.background = hlFill(h.color);
    return d;
  }));
}

/* ----- highlight action history: undo + redo (in-session) ----- */

function refreshHlButtons(st) {
  st = st || pdfState || epubState;
  const bar = $("#hlBar"); if (!bar) return;
  $("#hlUndo").disabled = !(st && st.undo && st.undo.length);
  $("#hlRedo").disabled = !(st && st.redo && st.redo.length);
  const er = $("#hlErase");
  if (er) {
    const on = !!(st && st.erasing);
    er.classList.toggle("active", on);
    er.setAttribute("aria-pressed", String(on));
  }
  if (pdfState && pdfState.capture) {
    pdfState.capture.style.cursor = pdfState.erasing ? "cell" : "crosshair";
  }
}

function pushHlAction(st, entry) {
  st.undo.push(entry);
  st.redo = [];
  refreshHlButtons(st);
}

function pdfAddHighlight(st, hl) {
  hlList(st, hl.page).push(hl);
  renderHighlights(st, hl.page);
  idbPut("highlights", hl).catch(() => {});
}
function pdfDelHighlight(st, hl) {
  st.hlByPage.set(hl.page, hlList(st, hl.page).filter((h) => h.id !== hl.id));
  renderHighlights(st, hl.page);
  idbDel("highlights", hl.id).catch(() => {});
}
function removeEpubHl(row) {
  const st = epubState; if (!st) return;
  st.anns.delete(row.id);
  try { rendition.annotations.remove(row.cfi, "highlight"); } catch (e) {}
  idbDel("highlights", row.id).catch(() => {});
  pushHlAction(st, { type: "delete", row });
  if (navigator.vibrate) { try { navigator.vibrate([10, 40]); } catch (e) {} }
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
    st.redo.push(last);
  } else {
    st.anns.set(last.row.id, last.row);
    try { addEpubAnnotation(last.row); } catch (e) {}
    idbPut("highlights", last.row).catch(() => {});
    st.redo.push(last);
  }
  refreshHlButtons(st);
  if (navigator.vibrate) { try { navigator.vibrate(12); } catch (e) {} }
  return true;
}

function redoEpubHighlight() {
  const st = epubState;
  if (!st || !st.redo.length) return false;
  const next = st.redo.pop();
  if (next.type === "add") {
    st.anns.set(next.row.id, next.row);
    addEpubAnnotation(next.row);
    idbPut("highlights", next.row).catch(() => {});
  } else {
    st.anns.delete(next.row.id);
    try { rendition.annotations.remove(next.row.cfi, "highlight"); } catch (e) {}
    idbDel("highlights", next.row.id).catch(() => {});
  }
  st.undo.push(next);
  refreshHlButtons(st);
  return true;
}

function undoHighlight() {
  if (!pdfState && epubState) return undoEpubHighlight();
  const st = pdfState; if (!st || !st.undo || !st.undo.length) return false;
  const last = st.undo.pop();
  if (last.type === "add") { pdfDelHighlight(st, last.hl); st.redo.push(last); }
  else { pdfAddHighlight(st, last.hl); st.redo.push(last); }
  refreshHlButtons(st);
  if (navigator.vibrate) { try { navigator.vibrate(12); } catch (e) {} }
  return true;
}

function redoHighlight() {
  if (!pdfState && epubState) return redoEpubHighlight();
  const st = pdfState; if (!st || !st.redo || !st.redo.length) return false;
  const next = st.redo.pop();
  if (next.type === "add") pdfAddHighlight(st, next.hl);
  else pdfDelHighlight(st, next.hl);
  st.undo.push(next);
  refreshHlButtons(st);
  return true;
}

function toggleEraser(on) {
  const st = pdfState || epubState; if (!st) return;
  st.erasing = on == null ? !st.erasing : !!on;
  refreshHlButtons(st);
  if (st.erasing) {
    toast(pdfState ? "الممحاة مفعّلة — اضغط على أي تظليل لحذفه" : "الممحاة مفعّلة — اضغط على تظليل لحذفه");
  }
}

function positionPdfCapture(st) {
  if (!st || !st.capture || !st.marker) return;
  const r = st.viewer.getBoundingClientRect();
  Object.assign(st.capture.style, {
    top: r.top + "px", left: r.left + "px",
    width: r.width + "px", height: r.height + "px",
  });
}

window.addEventListener("resize", () => {
  if (pdfState && pdfState.marker) positionPdfCapture(pdfState);
});

function toggleMarker(on) {
  if (!pdfState && epubState) {
    const st = epubState;
    st.marker = on == null ? !st.marker : on;
    if (!st.marker) st.erasing = false;
    document.body.classList.toggle("hl-active", st.marker);
    $("#markerBtn").classList.toggle("active", st.marker);
    $("#markerBtn").setAttribute("aria-pressed", String(st.marker));
    $("#hlBar").hidden = !st.marker;
    if (st.marker) st.color = st.color || "yellow";
    if (st.touchOverlay) st.touchOverlay.hidden = st.marker;
    // Reading mode disables text selection in chapter iframes (see
    // epubCssText) so the iOS callout cannot steal drags/taps; marker
    // mode re-enables it so highlights can be selected.
    if (rendition) for (const c of rendition.getContents()) {
      try { c.document.documentElement.classList.toggle("reader-select", st.marker); } catch (e) {}
    }
    refreshHlDots();
    refreshHlButtons(st);
    return;
  }
  const st = pdfState; if (!st || !st.capture) return;
  st.marker = on == null ? !st.marker : on;
  if (!st.marker) st.erasing = false;
  document.body.classList.toggle("hl-active", st.marker);
  if (!st.marker && st.cancelDraw) st.cancelDraw();
  $("#markerBtn").classList.toggle("active", st.marker);
  $("#markerBtn").setAttribute("aria-pressed", String(st.marker));
  $("#hlBar").hidden = !st.marker;
  st.capture.hidden = !st.marker;
  positionPdfCapture(st);
  refreshHlDots();
  refreshHlButtons(st);
}

function refreshHlDots() {
  const st = pdfState || epubState;
  for (const d of $("#hlBar").querySelectorAll(".hl-dot")) {
    const on = !!(st && d.dataset.color === st.color);
    d.classList.toggle("active", on);
    d.setAttribute("aria-pressed", String(on));
  }
}

function selectHlColor(color) {
  const st = pdfState || epubState;
  if (!st || !HL_COLOR_NAMES.includes(color)) return;
  st.color = color;
  st.erasing = false;
  localStorage.setItem("hlColor", color);
  refreshHlDots();
  refreshHlButtons(st);
}

$("#markerBtn").addEventListener("click", () => toggleMarker());
$("#hlBar").addEventListener("click", (e) => {
  const dot = e.target.closest(".hl-dot");
  if (dot) { selectHlColor(dot.dataset.color); return; }
  if (e.target.closest("#hlErase")) { toggleEraser(); return; }
  if (e.target.closest("#hlUndo")) { undoHighlight(); return; }
  if (e.target.closest("#hlRedo")) { redoHighlight(); return; }
  if (e.target.closest("#hlDone")) toggleMarker(false);
});
function isTypingTarget(t) {
  return !!(t && ((t.closest && t.closest("input, textarea, select, [contenteditable='true']")) || t.isContentEditable));
}

document.addEventListener("keydown", (e) => {
  const st = pdfState || epubState;
  if (!st || isTypingTarget(e.target)) return;
  const chromeOpen = !$("#settingsSheet").hidden || [...document.querySelectorAll(".modal")].some((m) => !m.hidden);
  if (e.key === "Escape" && st.marker && !chromeOpen) {
    e.preventDefault();
    e.stopImmediatePropagation(); // leave marker mode before the generic Escape handler
    toggleMarker(false);
    return;
  }
  const plain = !e.ctrlKey && !e.metaKey && !e.altKey && !chromeOpen;
  if (plain && (e.key === "h" || e.key === "H")) { e.preventDefault(); toggleMarker(); return; }
  if (plain && st.marker && (e.key === "e" || e.key === "E")) { e.preventDefault(); toggleEraser(); return; }
  if (plain && st.marker && /^[1-6]$/.test(e.key)) {
    e.preventDefault();
    selectHlColor(HL_COLOR_NAMES[Number(e.key) - 1]);
    return;
  }
  if ((e.ctrlKey || e.metaKey) && (e.key === "z" || e.key === "Z")) {
    e.preventDefault();
    if (e.shiftKey) redoHighlight(); else undoHighlight();
  } else if ((e.ctrlKey || e.metaKey) && (e.key === "y" || e.key === "Y")) {
    e.preventDefault();
    redoHighlight();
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

const THEME_COLORS = { light: "#f4f2ec", sepia: "#f4f2ec", dark: "#121513" };
const SUN_SVG = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4.2"/><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.2 5.2l1.4 1.4M17.4 17.4l1.4 1.4M18.8 5.2l-1.4 1.4M6.6 17.4l-1.4 1.4"/></svg>';
const MOON_SVG = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5Z"/></svg>';

function renderSettings() {
  $("#fontSizeVal").textContent = settings.fontSize;
  $("#lineHeightVal").textContent = settings.lineHeight;
  $("#stepVal").textContent = pdfStep() + "%";
  $("#epubStepVal").textContent = Math.min(100, Math.max(10, settings.epubStep || 50)) + "%";
  for (const b of $("#fontChips").children) b.classList.toggle("active", b.dataset.font === settings.fontFamily);
  for (const b of $("#themeChips").children) b.classList.toggle("active", b.dataset.theme === settings.theme);
  document.documentElement.dataset.theme = settings.theme;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", THEME_COLORS[settings.theme] || THEME_COLORS.sepia);
  const icon = settings.theme === "dark" ? MOON_SVG : SUN_SVG;
  const tb = $("#themeBtn");
  if (tb) { tb.innerHTML = icon; tb.title = "المظهر: " + themeLabel(settings.theme); }
  const rb = $("#readerThemeBtn");
  if (rb) rb.innerHTML = icon;
  if (typeof refreshInstallUI === "function") refreshInstallUI();
}
function themeLabel(t) { return t === "light" ? "فاتح" : t === "dark" ? "داكن" : "ورقي"; }
function cycleTheme() {
  const order = ["light", "sepia", "dark"];
  const next = order[(order.indexOf(settings.theme) + 1) % order.length] || "sepia";
  settings.theme = next;
  saveSettings();
  if (pdfState) retintPdfPages(); // the tint lives in the raster
  else if (epubState) refreshEpubHighlightTheme();
  toast("المظهر: " + themeLabel(next));
}

/* epub.js themes.fontSize() only puts an inline font-size on <body>
   (without !important), and book stylesheets set font-size on p/div/…
   directly. A direct rule on an element always beats a value inherited
   from body, so the settings appeared to do nothing on most real books.
   Fix: inject our own <style> into every chapter iframe, targeting the
   text elements themselves with !important, appended last in <head>.
   Headings keep a multiplier of the chosen size; inline elements inherit
   from their block so emphasis sizes survive. The shared font stylesheet
   is injected too: @font-face rules in the parent do not cross iframe
   boundaries, which previously made family changes cosmetic only. */
function epubCssText() {
  const s = settings.fontSize, lh = settings.lineHeight;
  const fam = FONTS[settings.fontFamily] || FONTS.amiri;
  const th = (THEMES[settings.theme] || THEMES.sepia).body;
  const size = (n) => Math.round(s * n) + "px";
  const text = "body p, body div, body li, body td, body th, body blockquote, body section, body article, body figcaption, body dt, body dd, body h1, body h2, body h3, body h4, body h5, body h6";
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
function epubFontStylesheetUrl() {
  return new URL(`fonts/fonts.css?v=${APP_VERSION.slice(1)}`, document.baseURI).href;
}
function ensureEpubFontStylesheet(doc) {
  const href = epubFontStylesheetUrl();
  let link = doc.querySelector("link[data-reader-fonts]");
  if (!link) {
    link = doc.createElement("link");
    link.rel = "stylesheet";
    link.setAttribute("data-reader-fonts", "true");
    doc.head.appendChild(link);
  }
  if (link.getAttribute("href") !== href) link.setAttribute("href", href);
}
function applyEpubCss(doc) {
  if (!doc || !doc.head || !doc.body) return;
  ensureEpubFontStylesheet(doc);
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
  if (pdfState) retintPdfPages(); // the tint lives in the raster now
});

/* ===== Library ===== */

function fmtSize(n) {
  return n > 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.round(n / 1024) + " KB";
}
function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/* ---------- Toasts ---------- */

function toast(msg, opts = {}) {
  const host = $("#toasts"); if (!host) return;
  const el = document.createElement("div");
  el.className = "toast" + (opts.kind ? " " + opts.kind : "");
  el.textContent = msg;
  host.appendChild(el);
  requestAnimationFrame(() => el.classList.add("in"));
  while (host.children.length > 3) host.firstElementChild.remove();
  setTimeout(() => {
    el.classList.remove("in");
    setTimeout(() => el.remove(), 340);
  }, opts.ms || 2600);
}

/* ---------- Modal helpers ---------- */

function showModal(m) {
  if (!m) return;
  m.__hideToken = (m.__hideToken || 0) + 1;
  m.hidden = false;
  requestAnimationFrame(() => m.classList.add("open"));
}
function hideModal(m) {
  if (!m || m.hidden) return;
  m.classList.remove("open");
  const token = (m.__hideToken = (m.__hideToken || 0) + 1);
  setTimeout(() => { if (m.__hideToken === token) m.hidden = true; }, 260);
}

let confirmResolve = null;
function askConfirm({ title, body, confirm: label = "تأكيد", danger = true }) {
  const m = $("#confirmModal");
  $("#confirmTitle").textContent = title || "تأكيد";
  $("#confirmBody").textContent = body || "";
  const ok = $("#confirmOk"), cancel = $("#confirmCancel");
  ok.textContent = label;
  ok.className = danger ? "danger-btn solid" : "primary-btn";
  if (confirmResolve) { const old = confirmResolve; confirmResolve = null; old(false); }
  showModal(m);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (v) => {
      if (settled) return;
      settled = true;
      if (confirmResolve === finish) confirmResolve = null;
      ok.removeEventListener("click", onOk);
      cancel.removeEventListener("click", onCancel);
      hideModal(m);
      resolve(v);
    };
    const onOk = () => finish(true);
    const onCancel = () => finish(false);
    confirmResolve = finish;
    ok.addEventListener("click", onOk);
    cancel.addEventListener("click", onCancel);
  });
}

/* ---------- PWA install guide ---------- */

const INSTALL_ICO = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v11"/><path d="m7.5 9.5 4.5 4.5 4.5-4.5"/><path d="M5 19.5h14"/></svg>';
const INFO_ICO = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v5.5"/><circle cx="12" cy="7.6" r=".6" fill="currentColor"/></svg>';

let deferredPrompt = null;

function isStandalone() {
  try {
    return (window.matchMedia && matchMedia("(display-mode: standalone)").matches)
      || window.navigator.standalone === true;
  } catch (e) { return false; }
}

function installPlatform() {
  const ua = navigator.userAgent || "";
  if (/iPad|iPhone|iPod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)) return "ios";
  if (/Android/i.test(ua)) return "android";
  return "desktop";
}

function installGuide() {
  const platform = installPlatform();
  const canPrompt = !!deferredPrompt;
  if (platform === "ios") {
    return {
      platform, canPrompt: false,
      steps: [
        "افتح هذه الصفحة في <b>Safari</b> (وليس داخل تطبيق آخر).",
        "اضغط زر <b>المشاركة</b> في شريط الأدوات.",
        "اختر <b>«إضافة إلى الشاشة الرئيسية»</b> ثم <b>«إضافة»</b>.",
      ],
      note: "على iPad: زر المشاركة أعلى الشاشة. إن لم يظهر الخيار فتأكد أنك في Safari.",
    };
  }
  if (platform === "android") {
    return {
      platform, canPrompt,
      steps: [
        canPrompt
          ? "اضغط زر <b>«تثبيت التطبيق»</b> بالأعلى."
          : "افتح قائمة المتصفح <b>⋮</b> ثم اختر <b>«تثبيت التطبيق»</b> أو <b>«إضافة إلى الشاشة الرئيسية»</b>.",
        "أكّد الإضافة — سيظهر <b>Reader</b> بين تطبيقاتك وعلى شاشتك الرئيسية.",
      ],
      note: "يعمل مع Chrome و Edge و Samsung Internet و Firefox على أندرويد.",
    };
  }
  return {
    platform, canPrompt,
    steps: [
      canPrompt
        ? "اضغط زر <b>«تثبيت التطبيق»</b> بالأعلى."
        : "اضغط أيقونة <b>التثبيت</b> في شريط العنوان، أو من قائمة المتصفح اختر <b>«تثبيت Reader»</b>.",
      "أكّد التثبيت — سيفتح التطبيق في نافذة مستقلة ويعمل دون إنترنت.",
    ],
    note: "في Chrome أو Edge على الحاسوب. على Mac مع Safari: قائمة ملف ← إضافة إلى الـ Dock.",
  };
}

function refreshInstallUI() {
  const standalone = isStandalone();
  const btn = $("#installBtn"); if (btn) btn.hidden = standalone;
  const row = $("#rowInstall"); if (row) row.hidden = standalone;
}

function installBodyHTML() {
  if (isStandalone()) {
    return `<p class="install-sub" style="margin:8px 0 4px">Reader مثبّت بالفعل على هذا الجهاز — افتحه من أيقونته على الشاشة الرئيسية. يعمل دون إنترنت ويحدّث نفسه تلقائيًا.</p>`;
  }
  const g = installGuide();
  const badge = g.platform === "ios" ? "آيفون / آيباد" : g.platform === "android" ? "أندرويد" : "حاسوب";
  return `
    ${g.canPrompt ? `<button id="installNow" class="primary-btn" type="button">${INSTALL_ICO} تثبيت التطبيق الآن</button>` : ""}
    <span class="install-kicker">${badge}</span>
    <h3 class="install-lead">أضف Reader إلى الشاشة الرئيسية</h3>
    <p class="install-sub">يفتح كتطبيق مستقل بشاشة كاملة، ويعمل دون إنترنت بعد أول فتح.</p>
    <ol class="steps">${g.steps.map((s) => `<li>${s}</li>`).join("")}</ol>
    <div class="install-note">${INFO_ICO}<span>${g.note}</span></div>`;
}

function openInstallSheet() {
  const body = $("#installBody");
  body.innerHTML = installBodyHTML();
  showModal($("#installSheet"));
  const now = $("#installNow");
  if (now) now.addEventListener("click", async () => {
    if (!deferredPrompt) return;
    const ev = deferredPrompt;
    deferredPrompt = null;
    try { ev.prompt(); await ev.userChoice; } catch (e) { /* dismissed */ }
    hideModal($("#installSheet"));
    refreshInstallUI();
  });
}

window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  deferredPrompt = e;
  refreshInstallUI();
});
window.addEventListener("appinstalled", () => {
  deferredPrompt = null;
  refreshInstallUI();
  toast("تم تثبيت التطبيق — ستجده على شاشتك الرئيسية", { kind: "good", ms: 3400 });
});

/* ---------- Bookshelf ---------- */

const PALETTE_COUNT = 6;

function coverInner(b, i) {
  if (b.cover) return `<img class="cover-img" src="${b.cover}" alt="" loading="lazy" decoding="async">`;
  return `<div class="cover-art" data-p="${i % PALETTE_COUNT}"><span>${esc(b.title || "؟")}</span></div>`;
}

function bookCardHTML(b, i) {
  const pct = Math.max(0, Math.min(100, Math.round(b.percent || 0)));
  const sub = b.author ? b.author : fmtSize(b.size);
  return `
  <article class="book" data-id="${esc(b.id)}" data-title="${esc(b.title)}">
    <div class="book-hit" role="button" tabindex="0" data-open="${esc(b.id)}" aria-label="افتح ${esc(b.title)}">
      <div class="cover">
        ${coverInner(b, i)}
        <span class="cover-progress"><span style="width:${pct}%"></span></span>
        ${pct > 0 ? `<span class="cover-pct">${pct}%</span>` : ""}
      </div>
      <div class="meta">
        <div class="title">${esc(b.title)}</div>
        <div class="sub">${esc(sub)}</div>
      </div>
    </div>
    <button class="book-more" type="button" data-more="${esc(b.id)}" aria-label="تعديل ${esc(b.title)}" title="تعديل الكتاب">
      <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><circle cx="5" cy="12" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="19" cy="12" r="1.7"/></svg>
    </button>
  </article>`;
}

function landingHTML() {
  return `
  <div class="empty landing">
    <section class="hero">
      <h2>مكتبتك، على جهازك</h2>
      <p>اقرأ EPUB و PDF دون حساب أو رفع. كتبك وتظليلاتك وتقدّم قراءتك تبقى على جهازك.</p>
      <div class="hero-actions">
        <button class="primary-btn lg" type="button" data-add>
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>
          أضف أول كتاب
        </button>
        ${isStandalone() ? "" : `<button class="text-btn" type="button" data-install>${INSTALL_ICO} تثبيت كتطبيق</button>`}
      </div>
      <div class="hero-trust">
        <span>يعمل دون إنترنت</span>
        <span>ملفاتك لا تُرفع</span>
        <span>EPUB و PDF</span>
      </div>
    </section>
    <p class="landing-foot">Reader · تطبيق للقراءة, مفتوح المصدر.</p>
  </div>`;
}

function updateLibCount(n) {
  const el = $("#libCount"); if (!el) return;
  if (!n) el.textContent = "جاهزة لكتبك";
  else if (n === 1) el.textContent = "كتاب واحد";
  else if (n === 2) el.textContent = "كتابان";
  else if (n <= 10) el.textContent = `${n} كتب`;
  else el.textContent = `${n} كتابًا`;
}

async function renderLibrary() {
  const list = $("#bookList");
  let books = [];
  try { books = await LocalStore.list(); }
  catch (e) {
    list.innerHTML = `<div class="empty">تعذر تحميل المكتبة<br/>${esc(String(e.message || e))}</div>`;
    return;
  }
  updateLibCount(books.length);
  $("#library").classList.toggle("is-empty", books.length === 0);
  if (!books.length) {
    list.classList.add("is-empty");
    list.innerHTML = landingHTML();
    return;
  }
  list.classList.remove("is-empty");
  list.innerHTML = books.map((b, i) => bookCardHTML(b, i)).join("");
}

/* ---------- Edit book sheet (title, author, cover) ---------- */

let editId = null, pendingCover, editHasCover = false, editIndex = 0;

async function openEdit(id) {
  let books = [];
  try { books = await LocalStore.list(); } catch (e) { return; }
  const b = books.find((x) => x.id === id);
  if (!b) return;
  editId = id; editIndex = books.indexOf(b);
  pendingCover = undefined;
  editHasCover = !!b.cover;
  $("#titleInput").value = b.title || "";
  $("#authorInput").value = b.author || "";
  $("#coverReset").hidden = !editHasCover;
  paintEditCover(b.cover, b.title);
  showModal($("#editSheet"));
  setTimeout(() => {
    try { $("#editSheet").querySelector(".modal-sheet").scrollTop = 0; } catch (e) {}
  }, 0);
}

function paintEditCover(cover, title) {
  const prev = $("#coverPreview"); if (!prev) return;
  prev.innerHTML = cover
    ? `<img class="cover-img" src="${cover}" alt="">`
    : `<div class="cover-art" data-p="${editIndex % PALETTE_COUNT}"><span>${esc(title || "؟")}</span></div>`;
}

async function saveEdit() {
  if (!editId) return;
  const title = $("#titleInput").value.trim().replace(/\s+/g, " ");
  if (!title) { toast("اكتب اسمًا للكتاب", { kind: "warn" }); $("#titleInput").focus(); return; }
  const author = $("#authorInput").value.trim().replace(/\s+/g, " ");
  const patch = { title, author };
  if (pendingCover !== undefined) patch.cover = pendingCover;
  const btn = $("#editSave");
  btn.classList.add("busy");
  try {
    await LocalStore.update(editId, patch);
    hideModal($("#editSheet"));
    editId = null;
    toast("تم حفظ التعديلات", { kind: "good" });
    await renderLibrary();
  } catch (e) {
    toast(String((e && e.message) || e || "تعذر الحفظ"), { kind: "error", ms: 3600 });
  } finally { btn.classList.remove("busy"); }
}

async function deleteFromEdit() {
  if (!editId) return;
  const id = editId;
  const title = $("#titleInput").value.trim() || "هذا الكتاب";
  const ok = await askConfirm({
    title: "حذف الكتاب؟",
    body: `سيُحذف «${title}» مع تقدّم القراءة والتظليلات المحفوظة له من هذا الجهاز. لا يمكن التراجع.`,
    confirm: "حذف",
  });
  if (!ok) return;
  try {
    await LocalStore.remove(id);
    hideModal($("#editSheet"));
    editId = null;
    toast("تم حذف الكتاب");
    await renderLibrary();
  } catch (e) {
    toast("تعذر حذف الكتاب", { kind: "error" });
  }
}

$("#coverPick").addEventListener("click", () => $("#coverInput").click());
$("#coverInput").addEventListener("change", async (e) => {
  const f = e.target.files && e.target.files[0];
  e.target.value = "";
  if (!f) return;
  const pick = $("#coverPick");
  pick.classList.add("busy");
  try {
    const url = await imageFileToCover(f);
    pendingCover = url;
    editHasCover = true;
    $("#coverReset").hidden = false;
    paintEditCover(url, $("#titleInput").value);
  } catch (err) {
    toast("تعذر قراءة الصورة — جرّب صورة أخرى", { kind: "error" });
  } finally { pick.classList.remove("busy"); }
});
$("#coverReset").addEventListener("click", () => {
  pendingCover = "";
  editHasCover = false;
  $("#coverReset").hidden = true;
  paintEditCover("", $("#titleInput").value);
});
$("#titleInput").addEventListener("input", () => {
  if (!editHasCover) paintEditCover("", $("#titleInput").value);
});
$("#editSave").addEventListener("click", saveEdit);
$("#editDelete").addEventListener("click", deleteFromEdit);

/* ---------- Library interactions ---------- */

$("#bookList").addEventListener("click", (e) => {
  const more = e.target.closest("[data-more]");
  if (more) { e.preventDefault(); openEdit(more.dataset.more); return; }
  const open = e.target.closest("[data-open]");
  if (open) openBook(open.dataset.open);
});
$("#bookList").addEventListener("keydown", (e) => {
  if (e.key !== "Enter" && e.key !== " ") return;
  const open = e.target.closest("[data-open]");
  if (!open) return;
  e.preventDefault();
  openBook(open.dataset.open);
});

document.addEventListener("click", (e) => {
  const closer = e.target.closest("[data-close]");
  if (closer) {
    const m = closer.closest(".modal");
    if (m) {
      if (m.id === "confirmModal") { const c = $("#confirmCancel"); if (c) c.click(); }
      else hideModal(m);
      return;
    }
  }
  const inst = e.target.closest("[data-install]");
  if (inst) { e.preventDefault(); openInstallSheet(); return; }
  const add = e.target.closest("[data-add]");
  if (add) { e.preventDefault(); $("#fileInput").click(); }
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (!$("#confirmModal").hidden) { $("#confirmCancel").click(); return; }
  const open = [...document.querySelectorAll(".modal")].find((m) => !m.hidden);
  if (open) { hideModal(open); return; }
  if (!$("#settingsSheet").hidden) $("#settingsSheet").hidden = true;
});

$("#installBtn").addEventListener("click", openInstallSheet);
$("#settingsInstall").addEventListener("click", () => {
  $("#settingsSheet").hidden = true;
  openInstallSheet();
});
$("#themeBtn").addEventListener("click", cycleTheme);
$("#readerThemeBtn").addEventListener("click", cycleTheme);

$("#uploadBtn").addEventListener("click", () => $("#fileInput").click());
function cleanTitle(name) {
  return String(name || "").replace(/\.(epub|pdf)$/i, "").replace(/_+/g, " ").replace(/\s+/g, " ").trim();
}
$("#fileInput").addEventListener("change", async (e) => {
  const files = [...e.target.files];
  e.target.value = "";
  if (!files.length) return;
  const btn = $("#uploadBtn");
  btn.classList.add("busy");
  let added = 0; const failed = [];
  for (const file of files) {
    const title = cleanTitle(file.name) || "كتاب";
    try {
      const id = await LocalStore.add(file, title);
      added++;
      queueCover(id, file);
    } catch (err) {
      failed.push(String((err && err.message) || err || "خطأ غير معروف"));
    }
  }
  btn.classList.remove("busy");
  await renderLibrary();
  if (added && !failed.length) {
    toast(added === 1 ? "أُضيف الكتاب إلى مكتبتك" : `أُضيفت ${added} كتب إلى مكتبتك`, { kind: "good" });
  } else if (added) {
    toast(`أُضيف ${added} وتعذّر ${failed.length}: ${failed[0]}`, { kind: "warn", ms: 4200 });
  } else if (failed.length) {
    toast(failed[0], { kind: "error", ms: 4200 });
  }
});

/* ---------- Cover extraction (best-effort, never blocks the shelf) ---------- */

const coverQueue = [];
let coverBusy = false, coverTimer = null;

function queueCover(id, file) {
  coverQueue.push({ id, file });
  clearTimeout(coverTimer);
  coverTimer = setTimeout(pumpCoverQueue, 900);
}

async function pumpCoverQueue() {
  if (coverBusy || !coverQueue.length) return;
  // Never compete with reading: resume when the library is shown again.
  if (!$("#reader").hidden) return;
  coverBusy = true;
  const job = coverQueue.shift();
  try {
    const cover = await makeCoverFor(job.file);
    if (cover) {
      await LocalStore.update(job.id, { cover });
      if ($("#reader").hidden) await renderLibrary();
    }
  } catch (e) { /* books still open without a cover */ }
  coverBusy = false;
  if (coverQueue.length) coverTimer = setTimeout(pumpCoverQueue, 320);
}

async function makeCoverFor(file) {
  const headBuf = await file.slice(0, 5).arrayBuffer();
  const head = String.fromCharCode.apply(null, new Uint8Array(headBuf));
  if (head === "%PDF-" || /\.pdf$/i.test(file.name || "")) return pdfCover(file);
  if (/\.epub$/i.test(file.name || "") || head.startsWith("PK")) return epubCover(file);
  return "";
}

async function pdfCover(file) {
  try {
    await ensurePdfLib();
    pdfjsLib.GlobalWorkerOptions.workerSrc = vendorUrl("pdf.worker.min.mjs");
    const data = await file.arrayBuffer();
    const docTask = pdfjsLib.getDocument({
      data, isOffscreenCanvasSupported: false,
      wasmUrl: new URL("vendor/wasm/", document.baseURI).href,
    });
    const doc = await docTask.promise;
    try {
      const page = await doc.getPage(1);
      const base = page.getViewport({ scale: 1 });
      const scale = Math.min(1.6, 720 / Math.max(1, base.height));
      const vp = page.getViewport({ scale });
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.floor(vp.width));
      canvas.height = Math.max(1, Math.floor(vp.height));
      const ctx = canvas.getContext("2d", { alpha: false });
      ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      return fitCoverImage(canvas, true);
    } finally {
      try { await docTask.destroy(); } catch (e) {}
    }
  } catch (e) { return ""; }
}

async function findEpubCoverName(zip) {
  let opfPath = null;
  const container = zip.file("META-INF/container.xml");
  if (container) {
    try {
      const xml = await container.async("string");
      const m = /full-path\s*=\s*"([^"]+)"/i.exec(xml);
      if (m) opfPath = m[1].replace(/^\.\//, "");
    } catch (e) {}
  }
  if (!opfPath || !zip.file(opfPath)) {
    opfPath = Object.keys(zip.files).find((n) => /\.opf$/i.test(n) && !zip.files[n].dir);
  }
  if (!opfPath || !zip.file(opfPath)) return null;
  const text = await zip.file(opfPath).async("string");
  const doc = new DOMParser().parseFromString(text, "application/xml");
  if (doc.getElementsByTagName("parsererror").length) return null;
  const els = [...doc.getElementsByTagName("*")];
  const items = els.filter((el) => el.localName === "item");
  const byId = new Map(items.map((it) => [it.getAttribute("id"), it]));
  let item = null;
  const meta = els.find((el) => el.localName === "meta" && (el.getAttribute("name") || "").toLowerCase() === "cover");
  if (meta) item = byId.get(meta.getAttribute("content"));
  if (!item) item = items.find((it) => /(^|\s)cover-image(\s|$)/i.test(it.getAttribute("properties") || ""));
  if (!item) item = items.find((it) => /cover/i.test(it.getAttribute("id") || "") && /^image\//i.test(it.getAttribute("media-type") || ""));
  if (!item) item = items.find((it) => /^image\//i.test(it.getAttribute("media-type") || "") && !/svg/i.test(it.getAttribute("media-type") || ""));
  if (!item || !item.getAttribute("href")) return null;
  const resolved = resolveZipPath(opfPath, item.getAttribute("href"));
  return resolved && zip.file(resolved) ? resolved : null;
}

async function epubCover(file) {
  try {
    await loadScriptOnce("jszip", vendorUrl("jszip.min.js"));
    if (typeof JSZip === "undefined") return "";
    const zip = await JSZip.loadAsync(await file.arrayBuffer());
    const name = await findEpubCoverName(zip);
    if (!name) return "";
    const blob = await zip.file(name).async("blob");
    if (!blob || !blob.size) return "";
    const url = URL.createObjectURL(blob);
    try {
      const img = await loadImage(url);
      return fitCoverImage(img);
    } finally { URL.revokeObjectURL(url); }
  } catch (e) { return ""; }
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("bad image"));
    img.src = src;
  });
}

function fitCoverImage(source, contain) {
  const W = 480, H = 720;
  const sw = source.naturalWidth || source.width || 1;
  const sh = source.naturalHeight || source.height || 1;
  const canvas = document.createElement("canvas");
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = contain ? "#efe7d8" : "#f4efe6";
  ctx.fillRect(0, 0, W, H);
  ctx.imageSmoothingQuality = "high";
  if (contain) {
    // Fit the full page inside the cover frame (used for PDFs so headers,
    // titles and margins near the page edge are not cropped away).
    const s = Math.min(W / sw, H / sh);
    const dw = sw * s, dh = sh * s;
    ctx.drawImage(source, (W - dw) / 2, (H - dh) / 2, dw, dh);
  } else {
    // Crop the source to the 2:3 cover aspect first, then draw into the exact
    // target rect. (A dest rect with negative offsets can paint nothing in
    // Chromium/Skia when scaling a detached canvas such as a pdf.js page.)
    const s = Math.max(W / sw, H / sh);
    const cw = Math.min(sw, W / s), ch = Math.min(sh, H / s);
    const sx = (sw - cw) / 2, sy = (sh - ch) / 2;
    ctx.drawImage(source, sx, sy, cw, ch, 0, 0, W, H);
  }
  return canvas.toDataURL("image/jpeg", 0.82);
}

async function imageFileToCover(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = await loadImage(url);
    return fitCoverImage(img);
  } finally { URL.revokeObjectURL(url); }
}

/* Set the footer progress label and the thin bar under the reader header. */
function setProgress(label, pct) {
  const el = $("#percent"); if (el) el.textContent = label;
  const bar = $("#pbar");
  if (bar) bar.style.width = Math.max(0, Math.min(100, Number(pct) || 0)) + "%";
}

/* ===== Reader ===== */

async function openBook(id) {
  currentBookId = id;
  $("#library").hidden = true;
  $("#reader").hidden = false;
  setProgress("…", 0);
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
    marker: false, erasing: false,
    color: localStorage.getItem("hlColor") || "yellow",
    anns: new Map(),
    undo: [], redo: [],
    zoom: { s: 1, x: 0, y: 0 },
    lockX: localStorage.getItem("epubLockX") === "1",
  };
  updateLockButton(epubState.lockX);

  /* ----- zoom: scale the epub container, same feel as the PDF reader ----- */
  const epubBox = () => viewer.querySelector(".epub-container");
  const applyZoom = () => {
    const box = epubBox(); if (!box || !epubState) return;
    const z = epubState.zoom;
    if (box.__readerBaseHeight == null) box.__readerBaseHeight = box.style.height || "100%";
    const zoomed = z.s > 1;
    box.style.transformOrigin = "0 0";
    // Transforming a full-height scroller makes its lower content unreachable:
    // the parent clips the scaled scrollport. Give it a layout height of H/s so
    // its scaled height is exactly H, then vertical movement can use scrollTop
    // all the way to the real end of the book (and epub.js keeps loading pages).
    box.style.height = zoomed ? `${viewer.clientHeight / z.s}px` : box.__readerBaseHeight;
    box.style.transform = zoomed ? `translate(${z.x}px, 0px) scale(${z.s})` : "";
    // Permanent will-change promotes the scroller to its own layer even at
    // scale 1, which degrades iOS momentum scrolling. Hint only while zoomed.
    box.style.willChange = zoomed ? "transform" : "";
  };
  const clampZoom = () => {
    const z = epubState.zoom, w = viewer.clientWidth;
    if (z.s <= 1) { z.s = 1; z.x = 0; z.y = 0; return; }
    z.x = Math.min(0, Math.max(w - w * z.s, z.x));
    z.y = 0; // vertical position belongs to the real scrollport, not a transform
  };
  const clampScroll = (top) => {
    const box = epubBox();
    return box ? Math.max(0, Math.min(top, box.scrollHeight - box.clientHeight)) : 0;
  };
  const zoomTo = (scale, at) => {
    const box = epubBox(), z = epubState.zoom;
    const next = Math.min(4, Math.max(1, scale));
    if (next === z.s) return;
    const previous = z.s, top = box ? box.scrollTop : 0;
    // Preserve the pinch anchor vertically by moving the actual scrollport.
    // This keeps progress, chapter loading and the end-of-book range intact.
    const nextTop = box ? top + at.y * (1 / previous - 1 / next) : 0;
    if (!epubState.lockX) z.x = at.x - (at.x - z.x) * (next / previous);
    z.y = 0;
    z.s = next;
    clampZoom(); applyZoom();
    if (box) box.scrollTop = clampScroll(nextTop);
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
        // Zoomed in: horizontal movement pans only when unlocked; vertical
        // movement always drives the real scrollport, divided by the scale so
        // the content follows the finger 1:1 instead of hitting a transform clamp.
        if (e.cancelable) e.preventDefault(); mode = "pan"; moved = true;
        const stepX = t.clientX - last.x, stepY = t.clientY - last.y;
        if (!epubState.lockX && stepX) {
          epubState.zoom.x += stepX;
          clampZoom(); applyZoom();
        }
        const box = epubBox();
        if (box && stepY) box.scrollTop -= stepY / epubState.zoom.s;
        last = { x: t.clientX, y: t.clientY };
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
      if (!rendition || pdfState) return;
      const box = epubBox();
      if (!box) return;
      e.preventDefault();
      const delta = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY;
      // Use the same real scroll range at every zoom level; dividing by the
      // scale keeps wheel movement visually consistent with touch panning.
      box.scrollTop += delta / (epubState.zoom.s || 1);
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
    idbPut("highlights", row).catch(() => {});
    pushHlAction(epubState, { type: "add", id: row.id, cfi: row.cfi, row });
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
    setProgress(pct + "%", pct);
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
/* iOS Safari drops canvases past ~16.7M pixels or 4096px a side, so the
   raster scale is capped independently of the layout zoom: a page stays
   visible (stretched) instead of going blank at deep zoom. */
const PDF_MAX_CANVAS_PX = 16777216, PDF_MAX_CANVAS_SIDE = 4096;
let pdfState = null;

/* The theme tint used for PDF pages, read from the active theme's CSS var. */
function pdfThemeFilter() {
  try {
    return getComputedStyle(document.documentElement).getPropertyValue("--pdf-filter").trim();
  } catch (e) { return ""; }
}

let canvasFilterSupport = null;
function supportsCanvasFilter() {
  if (canvasFilterSupport !== null) return canvasFilterSupport;
  try {
    const source = document.createElement("canvas");
    source.width = source.height = 1;
    const sctx = source.getContext("2d");
    sctx.fillStyle = "#ffffff";
    sctx.fillRect(0, 0, 1, 1);
    const target = document.createElement("canvas");
    target.width = target.height = 1;
    const ctx = target.getContext("2d");
    if (!ctx || !("filter" in ctx)) return (canvasFilterSupport = false);
    ctx.filter = "invert(1)";
    ctx.drawImage(source, 0, 0);
    const d = ctx.getImageData(0, 0, 1, 1).data;
    return (canvasFilterSupport = d[0] < 16 && d[1] < 16 && d[2] < 16 && d[3] > 0);
  } catch (e) { return (canvasFilterSupport = false); }
}

function compositeFill(ctx, operation, color, alpha, w, h) {
  ctx.save();
  ctx.globalCompositeOperation = operation;
  ctx.globalAlpha = alpha;
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, w, h);
  ctx.restore();
}

/* Canvas filters are missing or ignored in some browsers (notably Safari).
   Keep the tint baked into the raster, but use compositing there instead of
   falling back to a full-page CSS filter on every scroll and zoom frame. */
function paintPdfTint(canvas, ctx, surface, tint, theme) {
  const w = canvas.width, h = canvas.height;
  ctx.save();
  if ("filter" in ctx) ctx.filter = "none";
  ctx.globalCompositeOperation = "source-over";
  ctx.globalAlpha = 1;
  ctx.clearRect(0, 0, w, h);
  ctx.restore();
  canvas.style.filter = "";

  if (supportsCanvasFilter()) {
    try {
      ctx.filter = tint;
      ctx.drawImage(surface, 0, 0);
      ctx.filter = "none";
      return;
    } catch (e) {
      if ("filter" in ctx) ctx.filter = "none";
      ctx.globalCompositeOperation = "source-over";
      ctx.globalAlpha = 1;
      ctx.clearRect(0, 0, w, h);
    }
  }

  if (theme === "dark") {
    // Keep the original as the destination for hue/saturation, then invert
    // the temporary surface in place. This needs only two full-page rasters,
    // not a third temporary canvas on memory-constrained iOS devices.
    ctx.drawImage(surface, 0, 0);
    const sctx = surface.getContext("2d", { alpha: false });
    if ("filter" in sctx) sctx.filter = "none";
    sctx.globalCompositeOperation = "source-over";
    sctx.globalAlpha = 1;
    compositeFill(sctx, "difference", "#ffffff", 1, w, h);
    ctx.save();
    // Preserve the source hue/saturation where the browser supports it;
    // otherwise this degrades to a plain, still-readable inverted page.
    ctx.globalCompositeOperation = "luminosity";
    ctx.drawImage(surface, 0, 0);
    ctx.restore();
    compositeFill(ctx, "source-over", "#000000", .08, w, h);
    return;
  }

  if (theme === "sepia") {
    ctx.drawImage(surface, 0, 0);
    compositeFill(ctx, "color", "#b89b5e", .38, w, h);
    compositeFill(ctx, "saturation", "#808080", .15, w, h);
    compositeFill(ctx, "source-over", "#000000", .02, w, h);
    return;
  }

  // Unknown future themes still get a visual tint rather than no tint.
  canvas.style.filter = tint;
  ctx.drawImage(surface, 0, 0);
}

function retintPdfPages() {
  const st = pdfState; if (!st) return;
  st.themeVersion = (st.themeVersion || 0) + 1;
  st.renderedScale.clear();       // force a fresh raster with the new tint
  st.dirty = new Set([...st.rendered.keys(), ...st.rendering]);
  for (const page of st.hlByPage.keys()) renderHighlights(st, page);
  renderVisiblePdf();
}

function updateLockButton(on) {
  const lb = $("#lockBtn"); if (!lb) return;
  lb.classList.toggle("on", !!on);
  lb.setAttribute("aria-pressed", String(!!on));
  lb.setAttribute("aria-label", on ? "إلغاء قفل التمرير الأفقي" : "قفل التمرير الأفقي");
}
function viewerClass(pdf) {
  $("#viewer").classList.toggle("pdf", pdf);
  document.body.classList.toggle("pdf-mode", pdf);
  $("#rowSize").hidden = pdf;
  $("#rowLine").hidden = pdf;
  $("#rowFont").hidden = pdf;
  $("#rowStep").hidden = !pdf;
  $("#rowEpubStep").hidden = pdf;
  $("#lockBtn").hidden = false; // horizontal pan lock is useful in EPUB too
  updateLockButton(pdf ? pdfLockX() : !!(epubState && epubState.lockX));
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
  // Absolute, version-matched worker: a worker URL that 404s silently demotes
  // pdf.js to a fake worker on the main thread, which freezes scrolling.
  pdfjsLib.GlobalWorkerOptions.workerSrc = vendorUrl("pdf.worker.min.mjs");
  let doc;
  // isOffscreenCanvasSupported:false keeps pdf.js 6 painting into the DOM
  // canvas on the main thread instead of a renderer worker + OffscreenCanvas.
  // wasmUrl serves the JBIG2/JPX/QCMS decoders that ship as separate modules.
  const loadTask = pdfjsLib.getDocument({
    data: buf,
    isOffscreenCanvasSupported: false,
    // pdf.js rejects a wasmUrl that does not end in "/", so no ?v= here
    wasmUrl: new URL("vendor/wasm/", document.baseURI).href,
  });
  try { doc = await loadTask.promise; }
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
               rendered: new Map(), renderedScale: new Map(), sharpenTimer: null,
               rendering: new Set(), dirty: new Set(), themeVersion: 0,
               zoom, curPage: startPage, observer: null,
               marker: false, erasing: false, color: localStorage.getItem("hlColor") || "yellow",
               hlByPage: new Map(), capture: null, undo: [], redo: [] };
  pdfState = st;
  renderSettings();
  setLockX(pdfLockX()); // re-apply the saved horizontal-scroll lock (updates the icon)

  for (let i = 1; i <= doc.numPages; i++) {
    const wrap = document.createElement("div");
    wrap.className = "pdf-page";
    wrap.dataset.page = i;
    wrap.innerHTML = `<div class="pdf-ph">${i} / ${doc.numPages}</div><div class="hl-layer"></div>`;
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

  const pageAt = (clientX, clientY) => {
    for (let i = 0; i < st.wraps.length; i++) {
      const r = st.wraps[i].getBoundingClientRect();
      if (clientX >= r.left && clientX < r.right && clientY >= r.top && clientY < r.bottom) return i + 1;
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
  const hitAt = (page, px, py) => {
    const list = hlList(st, page);
    return [...list].reverse().find((h) =>
      px >= h.rect.x && px <= h.rect.x + h.rect.w && py >= h.rect.y && py <= h.rect.y + h.rect.h) || null;
  };
  const deletePdfHit = (hit) => {
    pdfDelHighlight(st, hit);
    pushHlAction(st, { type: "delete", hl: hit });
    if (navigator.vibrate) { try { navigator.vibrate([10, 40]); } catch (err) {} }
  };
  const releaseDraw = (d) => {
    if (!d || d.pointerId == null || !capture.hasPointerCapture) return;
    try { if (capture.hasPointerCapture(d.pointerId)) capture.releasePointerCapture(d.pointerId); } catch (e) {}
  };
  const cancelDraw = () => {
    if (!draw) return;
    const d = draw; draw = null;
    releaseDraw(d);
    d.el.remove();
    renderHighlights(st, d.page);
  };
  st.cancelDraw = cancelDraw;

  // One pointer path for touch, mouse, and pen. Additional pointers cancel a
  // draft instead of turning a pinch into an accidental highlight.
  capture.addEventListener("pointerdown", (e) => {
    if (!st.marker) return;
    if (!e.isPrimary || draw) { cancelDraw(); return; }
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const page = pageAt(e.clientX, e.clientY);
    if (!page) return;
    if (e.cancelable) e.preventDefault();
    const pr = st.wraps[page - 1].getBoundingClientRect();
    if (st.erasing) {
      const hit = hitAt(page, (e.clientX - pr.left) / pr.width, (e.clientY - pr.top) / pr.height);
      if (hit) deletePdfHit(hit);
      return;
    }
    draw = {
      pointerId: e.pointerId, page, pr, x0: e.clientX, y0: e.clientY,
      moved: false, rect: null, el: document.createElement("div"),
    };
    draw.el.className = "hl-rect hl-rect-draft";
    draw.el.style.background = hlFill(st.color);
    const layer = st.wraps[page - 1].querySelector(".hl-layer");
    if (layer) layer.appendChild(draw.el);
    try { capture.setPointerCapture(e.pointerId); } catch (err) {}
  }, { passive: false });
  capture.addEventListener("pointermove", (e) => {
    if (!draw || e.pointerId !== draw.pointerId) return;
    if (e.cancelable) e.preventDefault();
    if (!e.isPrimary) { cancelDraw(); return; }
    if (Math.abs(e.clientX - draw.x0) > 6 || Math.abs(e.clientY - draw.y0) > 6) draw.moved = true;
    const r = normRect(draw, e);
    draw.rect = r;
    draw.el.style.left = (r.x * 100) + "%";
    draw.el.style.top = (r.y * 100) + "%";
    draw.el.style.width = (r.w * 100) + "%";
    draw.el.style.height = (r.h * 100) + "%";
  }, { passive: false });
  const finishDraw = (e, cancelled) => {
    if (!draw || e.pointerId !== draw.pointerId) return;
    if (e.cancelable) e.preventDefault();
    const d = draw; draw = null;
    releaseDraw(d);
    d.el.remove();
    // A plain tap is never destructive; only the explicit eraser deletes.
    if (cancelled || !d.moved) { renderHighlights(st, d.page); return; }
    const r = d.rect;
    if (!r || r.w < 0.03 || r.h < 0.006) { renderHighlights(st, d.page); return; }
    const hl = {
      id: "hl-" + (crypto.randomUUID ? crypto.randomUUID() : String(Date.now())),
      bookId: st.id, page: d.page, rect: r, color: st.color, createdAt: Date.now(),
    };
    pdfAddHighlight(st, hl);
    pushHlAction(st, { type: "add", hl });
    if (navigator.vibrate) { try { navigator.vibrate(15); } catch (err) {} }
  };
  capture.addEventListener("pointerup", (e) => finishDraw(e, false), { passive: false });
  capture.addEventListener("pointercancel", (e) => finishDraw(e, true), { passive: false });
  capture.addEventListener("lostpointercapture", (e) => {
    if (draw && e.pointerId === draw.pointerId) cancelDraw();
  });

  loadHighlights(id).then((list) => {
    for (const h of list) hlList(st, h.page).push(h);
    for (const page of st.hlByPage.keys()) renderHighlights(st, page);
  }).catch(() => {});

  st.observer = new IntersectionObserver((entries) => {
    for (const en of entries) if (en.isIntersecting) renderPdfPage(Number(en.target.dataset.page));
  }, { root: viewer, rootMargin: "1500px 0px" });
  st.wraps.forEach((w) => st.observer.observe(w));

  sizePdfPages();
  // jump to the saved page once the first pages have real heights
  requestAnimationFrame(() => {
    const w = st.wraps[startPage - 1];
    if (startPage > 1 && w) viewer.scrollTop = w.offsetTop - 4;
    snapReadingX();
  });

  // Compute every page's real aspect ratio in the background so placeholder
  // heights stop shifting while you scroll (the source of scroll jank).
  let ratioCursor = 0;
  const computeRatios = async () => {
    if (pdfState !== st) return;
    const end = Math.min(st.doc.numPages, ratioCursor + 20);
    for (; ratioCursor < end; ratioCursor++) {
      if (st.ratios[ratioCursor] != null) continue;
      try {
        const pg = await st.doc.getPage(ratioCursor + 1);
        const vp = pg.getViewport({ scale: 1 });
        st.ratios[ratioCursor] = vp.height / vp.width;
      } catch (e) { st.ratios[ratioCursor] = 1.414; }
    }
    if (pdfState === st) { sizePdfPages(); if (ratioCursor < st.doc.numPages) setTimeout(computeRatios, 60); }
  };
  computeRatios();

  // Touch zones: left 37.5% = tap to advance lines / double-tap = next page;
  // right 37.5% = same backwards; middle 25% is a dead zone (used for the
  // long-press popup instead). Any touch that MOVED is a manual drag — the
  // browser's native scroll handles it and no tap action fires, so you can
  // swipe-scroll freely from anywhere on the screen.
  const TAP_SLOP = 12, TAP_MS = 350;
  let tx = 0, ty = 0, tTime = 0, multi = false, pinch = null;
  const tapZone = (clientX) => {
    const x = clientX - viewer.getBoundingClientRect().left, w = viewer.clientWidth;
    return x < w * 0.375 ? 1 : x > w * 0.625 ? -1 : 0; // 1=forward(left, RTL), 0=middle
  };
  const cancelAnim = () => { if (pdfAnim) { cancelAnimationFrame(pdfAnim); pdfAnim = null; } };
  scroller.addEventListener("touchstart", (e) => {
    if (e.touches.length === 2) {
      multi = true;
      const [a, b] = [e.touches[0], e.touches[1]];
      const sr = scroller.getBoundingClientRect();
      const mx = (a.clientX + b.clientX) / 2, my = (a.clientY + b.clientY) / 2;
      pinch = { d0: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) || 1,
                z0: st.zoom, mx, my, ax: mx - sr.left, ay: my - sr.top, z: st.zoom };
      scroller.style.transformOrigin = `${pinch.ax}px ${pinch.ay}px`;
      scroller.style.willChange = "transform";
      return;
    }
    if (e.touches.length > 1) { multi = true; return; }
    multi = false;
    cancelAnim(); // user grabbed the screen — stop any running tap animation
    tx = e.touches[0].clientX; ty = e.touches[0].clientY; tTime = Date.now();
  }, { passive: true });
  scroller.addEventListener("touchmove", (e) => {
    if (pinch && e.touches.length === 2) {
      const [a, b] = [e.touches[0], e.touches[1]];
      const d = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) || 1;
      pinch.z = Math.min(PDF_ZOOM_MAX, Math.max(PDF_ZOOM_MIN, pinch.z0 * d / pinch.d0));
      scroller.style.transform = `scale(${pinch.z / pinch.z0})`; // live preview, no re-render
      return;
    }
  }, { passive: true });
  // While locked, cancel horizontal-dominant swipes before the browser pans —
  // otherwise a fast fling drags the page sideways for a frame and the pin
  // snaps it back (visible jerk).
  scroller.addEventListener("touchmove", (e) => {
    if (!st.viewer.classList.contains("lock-x") || e.touches.length !== 1) return;
    const dx = Math.abs(e.touches[0].clientX - tx), dy = Math.abs(e.touches[0].clientY - ty);
    if (dx > 8 && dx > dy) e.preventDefault();
  }, { passive: false });
  scroller.addEventListener("contextmenu", (e) => e.preventDefault());
  let lastTap = { t: 0, side: 0, timer: null };
  scroller.addEventListener("touchend", (e) => {
    if (pinch && e.touches.length < 2) {
      // Pinch released. Commit the geometry while the preview transform is
      // still applied, then drop the transform on the next frame: clearing it
      // first would paint the old scale for one frame (the visible "blink").
      const p = pinch; pinch = null;
      commitZoom(p.z, p.mx, p.my, p.z0);
      requestAnimationFrame(() => {
        scroller.style.transform = "";
        scroller.style.transformOrigin = "";
        scroller.style.willChange = "";
      });
      return;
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
      const mid = viewer.scrollTop + viewer.clientHeight / 2;
      let no = st.curPage;
      for (let i = 0; i < st.wraps.length; i++) {
        const w = st.wraps[i];
        if (mid >= w.offsetTop && mid < w.offsetTop + w.offsetHeight) { no = i + 1; break; }
      }
      if (st.dirty && st.dirty.size) renderVisiblePdf(1); // sharpen near pages
      if (no !== st.curPage) {
        st.curPage = no;
        setProgress(`${no} / ${st.doc.numPages}`, (no / st.doc.numPages) * 100);
        clearTimeout(saveTimer);
        saveTimer = setTimeout(() => {
          LocalStore.saveProgress(st.id, `page:${no}`, Math.round((no / st.doc.numPages) * 100)).catch(() => {});
        }, 800);
      }
    });
  }, { passive: true });

  setProgress(`${startPage} / ${doc.numPages}`, ((startPage - 1) / Math.max(1, doc.numPages)) * 100);
}

/* Set a page wrap's height, compensating scrollTop when pages above the
   viewport change size — otherwise background ratio fixes jump the view. */
function setWrapSize(wrap, wCss, hCss) {
  const st = pdfState; if (!st) { wrap.style.height = hCss + "px"; return; }
  const v = st.viewer;
  if (wrap.offsetTop < v.scrollTop && Math.abs(wrap.offsetHeight - hCss) > 1) {
    v.scrollTop += hCss - wrap.offsetHeight;
  }
  wrap.style.width = wCss + "px";
  wrap.style.height = hCss + "px";
}

function sizePdfPages(fast) {
  const st = pdfState; if (!st) return;
  const w = st.viewer.clientWidth * st.zoom;
  st.wraps.forEach((wrap, i) => {
    const h = Math.round(w * (st.ratios[i] || 1.414));
    if (fast) { wrap.style.width = w + "px"; wrap.style.height = h + "px"; }
    else setWrapSize(wrap, w, h); // compensates scroll for pages above the view
  });
}

async function renderPdfPage(no, force, quick) {
  const st = pdfState;
  if (!st || st.rendering.has(no) || no < 1 || no > st.doc.numPages) return;
  if (!force && st.rendered.has(no) && !(st.dirty && st.dirty.has(no))) return;
  st.rendering.add(no);
  const version = st.themeVersion || 0, theme = settings.theme, tint = pdfThemeFilter();
  let retry = false;
  const stale = () => {
    if (pdfState === st && version === (st.themeVersion || 0) && theme === settings.theme) return false;
    retry = true;
    if (st.dirty) st.dirty.add(no);
    return true;
  };
  try {
    const page = await st.doc.getPage(no);
    if (stale()) return;
    const vp1 = page.getViewport({ scale: 1 });
    st.ratios[no - 1] = vp1.height / vp1.width;
    const zoom = st.zoom;
    const cssW = st.viewer.clientWidth;
    setWrapSize(st.wraps[no - 1], Math.round(cssW * zoom), Math.round(cssW * zoom * (vp1.height / vp1.width)));
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    // Full quality is one device pixel per CSS pixel at the current zoom; the
    // quick pass is one raster pixel per CSS pixel (no dpr), i.e. 4x cheaper,
    // which is what makes a pinch release look instant.
    const need = zoom * dpr * (cssW / vp1.width);
    let scale = quick ? Math.min(need, zoom * (cssW / vp1.width)) : need;
    const pxW = vp1.width * scale, pxH = vp1.height * scale;
    const over = Math.max(pxW / PDF_MAX_CANVAS_SIDE, pxH / PDF_MAX_CANVAS_SIDE, Math.sqrt((pxW * pxH) / PDF_MAX_CANVAS_PX));
    if (over > 1) scale /= over;
    // Already as sharp as this request would be? Keep the canvas we have:
    // zooming out over sharp pages costs nothing and never flashes.
    const have = st.renderedScale.get(no);
    if (have != null && have >= scale * 0.98 && st.rendered.has(no)) {
      if (st.dirty) st.dirty.delete(no); // the existing raster is already sharp enough
      return;
    }
    const vp = page.getViewport({ scale });
    const canvas = document.createElement("canvas");
    canvas.width = Math.floor(vp.width);
    canvas.height = Math.floor(vp.height);
    const ctx = canvas.getContext("2d", { alpha: false });
    // Render tinted themes into a separate surface so both the native filter
    // path and the compositing fallback can bake the result into the raster.
    const surface = tint ? document.createElement("canvas") : canvas;
    if (tint) { surface.width = canvas.width; surface.height = canvas.height; }
    const paintCtx = tint ? surface.getContext("2d", { alpha: false }) : ctx;
    await page.render({ canvasContext: paintCtx, viewport: vp }).promise;
    if (stale()) return;
    if (tint) paintPdfTint(canvas, ctx, surface, tint, theme);
    const wrap = st.wraps[no - 1];
    const layer = wrap.querySelector(".hl-layer");
    wrap.replaceChildren(canvas);
    if (layer) wrap.appendChild(layer); // highlights stay above the page
    st.rendered.set(no, canvas);
    st.renderedScale.set(no, scale);
    if (st.dirty) st.dirty.delete(no);
    // keep memory bounded: drop canvases far from the current page
    if (st.rendered.size > 16) {
      for (const [n, c] of st.rendered) {
        if (Math.abs(n - st.curPage) > 10) {
          c.parentElement.replaceChildren();
          st.rendered.delete(n); st.renderedScale.delete(n);
        }
      }
    }
  } catch (e) {
    // A theme change can also reject an in-flight pdf.js render. Treat that
    // like any other stale result so the visible page is not left dirty.
    stale();
  } finally {
    st.rendering.delete(no);
    // A theme change may have arrived while this page was rendering. Never
    // install that stale raster; replace it with one from the current theme.
    if (retry && pdfState === st && st.dirty && st.dirty.has(no)) {
      renderPdfPage(no, true, quick);
    }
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
  const target = st.wraps[st.curPage - 1 + dir];
  if (target) {
    snapReadingX();
    animateScroll(target.offsetTop - 4);
  }
}

/* Horizontal scroll lock: PDF scroll range, or EPUB horizontal zoom pan. */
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
  updateLockButton(on);
}
function setEpubLockX(on) {
  const st = epubState; if (!st) return;
  st.lockX = !!on;
  localStorage.setItem("epubLockX", on ? "1" : "");
  updateLockButton(st.lockX);
}
$("#lockBtn").addEventListener("click", () => {
  if (pdfState) setLockX(!pdfLockX());
  else if (epubState) setEpubLockX(!epubState.lockX);
});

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

/* Commit a new zoom level (pinch release / double-tap toggle), keeping the
   content under the anchor point visually in place. z0 = zoom before. */
function commitZoom(z2, anchorX, anchorY, z0) {
  const st = pdfState; if (!st) return;
  const v = st.viewer, vr = v.getBoundingClientRect();
  z2 = Math.min(PDF_ZOOM_MAX, Math.max(PDF_ZOOM_MIN, z2));
  const s = z2 / z0;
  if (Math.abs(s - 1) < 0.005) { st.zoom = z2; return; }
  const ax = anchorX - vr.left, ay = anchorY - vr.top;
  const contentY = v.scrollTop + ay;
  const contentX = v.scrollLeft + ax;
  st.zoom = z2;
  localStorage.setItem("pdfZoom", String(z2));
  // Existing canvases stretch with their page boxes (CSS 100%): the new zoom
  // appears instantly. They are re-rendered at the new resolution page by
  // page while you read — no blank pause, no full-document scan.
  st.dirty = new Set(st.rendered.keys());
  sizePdfPages(true);
  v.scrollTop = contentY * s - ay;
  if (!pdfLockX()) v.scrollLeft = contentX * s - ax;
  // Two passes: a cheap raster of the visible page lands inside ~a frame, so
  // the pinch feels like it simply kept going; the sharp pass replaces it as
  // soon as the browser is idle instead of blocking the release for seconds.
  const near = [st.curPage - 1, st.curPage, st.curPage + 1].filter((n) => n >= 1 && n <= st.doc.numPages);
  for (const n of near) renderPdfPage(n, true, true);
  clearTimeout(st.sharpenTimer);
  st.sharpenTimer = setTimeout(() => {
    if (pdfState !== st) return;
    renderPdfPage(st.curPage, true, false);
    renderVisiblePdf();
  }, 120);
}

/* Re-render the pages around the reading position (used after zoom commits
   and while reading to sharpen anything still showing a stretched canvas). */
function renderVisiblePdf(extra) {
  const st = pdfState; if (!st) return;
  const pad = extra == null ? 2 : extra;
  const from = Math.max(1, st.curPage - pad), to = Math.min(st.doc.numPages, st.curPage + pad + 1);
  for (let i = from; i <= to; i++) renderPdfPage(i, true);
}

$("#backBtn").addEventListener("click", () => {
  if (pdfState) {
    if (pdfState.cancelDraw) pdfState.cancelDraw();
    pdfState.observer.disconnect();
    if (pdfState.capture) pdfState.capture.remove();
    pdfState = null;
  }
  $("#hlBar").hidden = true;
  $("#markerBtn").classList.remove("active");
  $("#markerBtn").setAttribute("aria-pressed", "false");
  if (rendition) { rendition.destroy(); rendition = null; }
  book = null; currentBookId = null; epubState = null;
  viewerClass(false);
  document.body.classList.remove("hl-active");
  $("#reader").classList.remove("immersive");
  $("#reader").hidden = true;
  $("#settingsSheet").hidden = true;
  $("#library").hidden = false;
  renderLibrary();
  // resume cover extraction that was queued while the reader was open
  if (coverQueue.length) { clearTimeout(coverTimer); coverTimer = setTimeout(pumpCoverQueue, 450); }
});

$("#settingsBtn").addEventListener("click", () => {
  const sheet = $("#settingsSheet");
  sheet.hidden = !sheet.hidden;
});
$("#settingsClose").addEventListener("click", () => { $("#settingsSheet").hidden = true; });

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
