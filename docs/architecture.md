# Architecture

The app is a static site. `public/app.js` is a single script (no modules, no
build) organised in sections; this document explains the parts that are not
obvious.

## Storage (IndexedDB)

Database `reader` (version 1) with three object stores:

| Store | Key | Shape |
|---|---|---|
| `books` | `id` | `{ id, title, author, cover, size, blob, addedAt }` — the file, editable metadata and optional cover JPEG data URL |
| `progress` | `bookId` | `{ bookId, cfi, percent, updatedAt }` — `cfi` is an EPUB CFI or `page:N` for PDFs |
| `highlights` | `id` (+ index `by_book`) | PDF: `{ id, bookId, kind? , page, rect, color, createdAt }`; EPUB: `{ id, bookId, kind: "cfi", cfi, color, createdAt }` |

`rect` is normalised to the page: `{x, y, w, h}` in 0..1, so highlights survive
zoom, re-renders and rotation. Settings live in `localStorage.readerSettings`
(theme is mirrored to `document.documentElement.dataset.theme` before first
paint by an inline head script).

`LocalStore` is the only storage implementation (`list`, `blob`, `add`,
`remove`, `update`, `getProgress`, `saveProgress`). `list()` merges each book's
saved percentage from `progress` and tolerates older rows without `author` or
`cover`. Adding another backend means implementing that interface — nothing
else in the reader knows where bytes come from.

## Covers and library

Covers are extracted lazily after import: `queueCover()` pushes `{id, file}`
and `pumpCoverQueue()` processes one job at a time only while the library (not
the reader) is visible, so extraction never competes with a test or a reading
session. EPUB covers are located via the OPF (`meta[name=cover]`,
`properties="cover-image"`, an id matching `/cover/i`, or the first image) and
decoded from the zip with JSZip; PDFs render page 1 with pdf.js. Both are
resized to a 480×720 JPEG (`fitCoverImage`: cover-crop for EPUB artwork, contain
for PDF pages so headers aren't cut off) and stored in `books.cover`. Any
failure is swallowed and the shelf shows deterministic gradient placeholder art
(`.cover-art[data-p="0..5"]`) with the title initials.

Editing a book patches only `title`, `author` and `cover` (`LocalStore.update`)
so the stored blob is untouched; deleting asks for confirmation through the
in-app `askConfirm()` modal, not `confirm()`.

## Installable PWA

`public/manifest.json` declares the standalone app (`Reader — قارئ الكتب
العربية`), theme/background colours and PNG/SVG icons under `public/icons/`.
iOS-specific meta tags (`apple-mobile-web-app-*`, `apple-touch-icon`) sit in
`index.html`. `beforeinstallprompt` is captured so the install sheet can offer
a one-tap native prompt; otherwise `installGuide()` derives platform-specific
steps from the user agent (Safari iOS, Android browsers, desktop). The install
sheet is reachable from the topbar, the empty-library landing page and the
settings sheet, and hides itself when running standalone.

## EPUB reader

epub.ts (the maintained epub.js rewrite, vendored UMD build) renders each
section into an iframe, in continuous `scrolled` flow
(the continuous manager stacks sections vertically in one scrolling
container, like the PDF reader; neighbouring sections load as you scroll
toward them and far ones are trimmed). Consequences:

- Touch events do not bubble out of the iframe, so gesture handlers are attached
  to the iframe document on every `rendered` event (guarded per document, not
  per Contents wrapper). Vertical drags are driven in JavaScript: the chapter
  iframe is non-scrollable and WebKit/iOS does not latch a touch-scroll
  started inside it to the parent container, so native scrolling silently
  does nothing on iPad. Chapters therefore use `touch-action: none` in
  reading mode (marker mode restores `pan-y`) and the drag handler owns the
  gesture, scrolling the container in strict 1:1 finger tracking with no
  momentum (the page stops where the finger lifts); taps have a
  moved-flag/slop test plus a compatibility-mouse fallback for cancelled
  touchends. Side taps scroll by the EPUB tap step (settings sheet,
  10–100% of the viewport height, default 50%) with a short eased
  animation that any new touch cancels; horizontal swipes still turn
  pages. Reading mode disables text selection in chapters (iOS callout
  guard); marker mode re-enables it. Horizontal swipes and pinch are handled
  in code.
- The iframe is scaled by pinch zoom, so `clientX` must be mapped through
  `frameElement.getBoundingClientRect()` before testing tap zones.
- **Zoomed scrolling**: at scale `s`, `applyZoom()` gives the container a
  layout height of `viewerHeight / s`, so its scaled scrollport remains one
  viewer high. Vertical touch and wheel movement update the real `scrollTop`
  (divided by `s` for 1:1 visual tracking), preserving chapter loading,
  progress and the actual end-of-book range. Horizontal movement uses the
  transform's x translation; the shared lock button disables that movement in
  EPUB and persists as `epubLockX`, while PDF keeps its separate scroll lock.
- Font size/family/line-height cannot rely on epub.js body overrides:
  `themes.fontSize()` sets an inline style on `<body>` only, and a book's own
  `p { font-size: … }` rule beats anything inherited from body. `applyEpubCss()`
  therefore injects a `<style id="reader-epub-css">` into every chapter,
  targeting paragraphs, headings and other text elements with `!important`;
  `applyToRendition()` rescales `scrollTop` by the height ratio so the reading
  position survives a size change.
- **Self-hosted fonts**: `public/fonts/fonts.css` is loaded by the parent app
  and injected into each chapter iframe by `ensureEpubFontStylesheet()`.
  Parent `@font-face` rules do not cross iframe boundaries, so this shared
  stylesheet is what makes family changes affect the actual glyphs. Amiri,
  Noto Naskh Arabic, Reem Kufi, Tajawal and all five Thmanyah Serif Display
  weights are local files, precached by the service worker for offline use.
- Direction comes from the spine's `page-progression-direction`; when absent,
  Arabic books default to RTL so tap zones and page order are right.

### Repairing converter-broken Arabic

Some PDF→EPUB converters write Arabic as **presentation forms in visual order**
(`ﺮﻋﺎﺸﻟا` instead of `الشاعر`). No font can join that. Before handing the file to
epub.js, `normalizeEpub()` unzips it, walks every text node and:

1. repairs ligatures whose NFKC decomposition loses the lam (U+FC5E–FC63) or
   adds a space (vowel forms),
2. reverses runs back to logical order, keeping LTR runs (Latin, digits) intact
   and reversing by grapheme so diacritics stay attached,
3. applies NFKC to turn presentation forms into base letters,
4. fixes the transposed definite article (`امل` → `الم`) inside words that
   contained presentation forms.

Files that do not contain presentation forms are returned untouched.

## PDF reader

pdf.js renders pages to canvases inside `.pdf-page` wrappers stacked in a
scrolling `#viewer`.

- **Lazy rendering**: an `IntersectionObserver` (1500px margin) renders pages
  near the viewport; canvases further than ~10 pages away are dropped to bound
  memory.
- **Stable geometry**: every wrapper has an explicit width/height derived from
  the page's aspect ratio (`ratios[]`, computed progressively in the background).
  That stops layout shifts while scrolling, and `setWrapSize()` compensates
  `scrollTop` when a page *above* the viewport changes size.
- **Zoom** is a float (0.7–3.0) applied to page width. Pinch previews with a CSS
  `transform` on the page container; on release `commitZoom()` rewrites the
  wrapper sizes and re-anchors scroll so the content under the fingers stays
  put, then renders in two passes: a cheap raster of the visible pages at one
  raster pixel per CSS pixel lands within a frame, and a deferred pass replaces
  it with the full device-pixel version (`renderedScale` keeps the sharper
  canvas, so zooming out never re-renders or flashes). Raster scale is capped
  by `PDF_MAX_CANVAS_SIDE`/`PDF_MAX_CANVAS_PX` so iOS cannot drop a page.
- **Theme tint** is baked into each page raster when it is painted (pdf.js
  resets `ctx.filter` itself, so the finished page is blitted through a
  filtered context). A 1×1 pixel probe verifies that canvas filters actually
  work; browsers that expose but ignore `ctx.filter` (notably Safari) use
  canvas compositing instead — inversion/luminosity for dark and
  colour/saturation for sepia — rather than a full-page CSS filter, which made
  iOS re-composite multi-megapixel canvases on every zoom and scroll frame.
  `themeVersion` and `dirty` tracking discard stale in-flight renders, retry
  them under the current theme, and retint offscreen pages when revisited.
- **Horizontal lock** removes the horizontal scroll range entirely: the wrapper
  is offset with a negative margin equal to the saved `scrollLeft`, and
  `overflow-x: hidden` plus `touch-action: pan-y` prevent any sideways panning.
  Unlocking restores geometry first, then the saved position.

## Gestures (PDF)

`#viewer` is split into three zones: left 37.5% (forward), middle 25%, right
37.5%. A touch counts as a tap only if it moved ≤12px and lasted ≤350ms —
anything else is a native scroll and is ignored. Single tap on a side scrolls
~85% of the viewport (`pdfStep`, adjustable); double tap on a side jumps a page;
middle tap toggles immersive mode. While the marker overlay is active
(`.hl-capture`, `touch-action: none`) all of that is bypassed and touches draw.

## Highlights

Each page wrapper contains a `.hl-layer` above the canvas. `renderPdfPage()`
always re-appends that layer after replacing the canvas, so highlights survive
zoom re-renders. Drawing uses Pointer Events for touch, mouse and pen, captures
the active pointer, and normalises coordinates against the page's bounding box.
Additional pointers and cancelled gestures remove the draft instead of leaving
it stuck. Plain taps are non-destructive; only the explicit eraser deletes the
topmost highlight under the pointer. Actions write to IndexedDB and push onto
an in-session undo stack (`add` and `delete` actions both undoable).

The floating `#hlBar` has 40px hit targets, two rows on phones and one on wider
screens, six theme-aware colours, and undo/redo; any new action clears the redo
stack. Shortcuts are `H` (marker), `1`–`6` (colour), `E` (eraser), `Esc` (exit),
and `Ctrl+Z` / `Ctrl+Shift+Z` (undo/redo). EPUB highlights are epub.js
annotations stored as CFI rows; tapping one while the eraser is active removes
it and pushes the same undoable `delete` action. Theme changes reapply annotation
colours and blend modes without duplicating them. Highlights are read back when
opening the book and persisted to the `highlights` store.

## Service worker

`sw.js` precaches the shell (versioned URLs), including the manifest, app
icons and self-hosted reading fonts, and serves cache-first with a network
fallback, refreshing entries in the background. The asset version
lives once in `index.html` (`window.__READER_V__`); the page registers
`sw.js?v=<VERSION>` and the worker derives its cache name and precache URLs
from that query, so they cannot skew. Install is non-atomic: the core shell
is precached, vendor libraries are best-effort per asset, and the worker
activates regardless — one 404 must not discard the whole install (the old
atomic `addAll` did exactly that, silently).

Vendor libraries are not loaded in `index.html`: `app.js` injects jszip +
epub.ts only when an EPUB opens, and pdf.js only when a PDF opens (the PDF
worker URL is absolute and version-matched). Closing a PDF cancels render
tasks and destroys the pdf.js document instead of leaking it across books.

EPUB gestures are captured by a parent-document touch layer over the
viewer (`.epub-touch`), hidden in marker mode. Touch events that start
inside the chapter iframes are unreliable on iPadOS — standalone web app
included — so the iframe is out of the gesture path entirely.
