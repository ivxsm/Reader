# Architecture

The app is a static site. `public/app.js` is a single script (no modules, no
build) organised in sections; this document explains the parts that are not
obvious.

## Storage (IndexedDB)

Database `reader` (version 1) with three object stores:

| Store | Key | Shape |
|---|---|---|
| `books` | `id` | `{ id, title, size, blob, addedAt }` — the file itself |
| `progress` | `bookId` | `{ bookId, cfi, percent, updatedAt }` — `cfi` is an EPUB CFI or `page:N` for PDFs |
| `highlights` | `id` (+ index `by_book`) | `{ id, bookId, page, rect, color, createdAt }` |

`rect` is normalised to the page: `{x, y, w, h}` in 0..1, so highlights survive
zoom, re-renders and rotation. Settings live in `localStorage.readerSettings`.

`LocalStore` is the only storage implementation (`list`, `blob`, `add`,
`remove`, `getProgress`, `saveProgress`). Adding another backend means
implementing that interface — nothing else in the reader knows where bytes come
from.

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
- Font size/family/line-height cannot rely on epub.js body overrides:
  `themes.fontSize()` sets an inline style on `<body>` only, and a book's own
  `p { font-size: … }` rule beats anything inherited from body. `applyEpubCss()`
  therefore injects a `<style id="reader-epub-css">` into every chapter,
  targeting the text elements with `!important` (headings get multipliers of
  the chosen size); `applyToRendition()` rescales `scrollTop` by the
  height ratio so the reading position survives a size change.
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

- **Tiered priority pipeline**: an `IntersectionObserver` (1200px margin)
  prefetches a wide window at low quality, and a settle-time pass
  (`pumpAhead`, 150ms debounce) queues visible pages at full sharpness,
  the next 3 pages in the reading direction at full, then low-res pages
  further ahead and a few behind; an idle pass (500ms no touch, queue
  drained) extends full coverage to +5 and low to ±8. Rendering runs 2
  wide through one queue with dedupe/promotion (a queued low job is
  upgraded in place by a full request; a queued full job is never
  downgraded); stale or out-of-window jobs drop at dequeue. Renders are
  cancellable and generation-guarded, so a zoom commit or close discards
  superseded rasters instead of installing them. Each wrap owns a
  permanent canvas under its highlight layer; renders paint into a
  throwaway canvas and blit in, so installs never churn the DOM. The
  throwaway is an `OffscreenCanvas` painted by pdf.js's renderer worker
  (v6, loaded as an ES module; DOM-canvas fallback where OffscreenCanvas
  is unavailable), so painting never blocks the scrolling main thread —
  with pdf.js 3.11 every paint operation executed on the main thread in
  chunks, which is what made scrolling itself jank on iPad despite pages
  being ready ahead. Scroll
  velocity is tracked per frame: above ~1.5 viewports/s the reader is
  "flinging" — only fast 0.35× low renders are queued (full renders cap
  at 1 concurrent) so a readable page lands immediately wherever the
  scroll stops, and the settle pass sharpens it after. Canvases are
  capped at iOS limits (4096px side, 16.7M pixels, 64M-byte area via
  `canvasMaxAreaInBytes`) and retained pages share a ~40M-pixel budget
  with directional retention (full: cur−2..cur+5 moving down, mirrored
  moving up; low: ±8; visible always kept); eviction zeroes backing
  stores and never destroys the highlight layer.
- **Stable geometry**: every wrapper has an explicit width/height derived from
  the page's aspect ratio (`ratios[]`). Ratios are measured during real
  renders only — there is no background sweep over every page. Page offsets
  are cached arithmetic (padding + heights + margins) with no `offsetTop`
  reads in scroll/resize paths, and `setWrapSize()` compensates `scrollTop`
  from the cache when a page *above* the viewport changes size.
- **Zoom** is a float (0.7–3.0) applied to page width. Pinch previews with a
  translating/scaling CSS `transform` that tracks the moving midpoint; on
  release (both fingers up) `commitZoom()` captures the anchor as
  (page, fractionX, fractionY) from cached offsets, rewrites wrapper sizes,
  and restores the anchor exactly — margins and placeholder ratios cannot
  drift it. Visible canvases then sharpen through the render queue. Safari's
  native gesture zoom is blocked while the PDF reader is open
  (`gesturestart`/`gesturechange` guard plus `touch-action: pan-x pan-y`).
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
zoom re-renders. Drawing normalises coordinates against the page's bounding box,
writes to IndexedDB, and pushes onto an in-session undo stack (`add` and
`delete` actions both undoable).

## Service worker

`sw.js` precaches the shell (versioned URLs) and serves cache-first with a
network fallback, refreshing entries in the background. The asset version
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
