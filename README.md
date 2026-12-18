# Reader

An **offline-first Arabic EPUB & PDF reader** that runs entirely in the browser.
Books, reading position, settings and highlights never leave the device — there
is no server, no account, and no upload.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

## Features

**EPUB**
- Continuous vertical scrolling like the PDF reader, RTL-correct tap zones
  (left = advance a screen in Arabic), horizontal swipe to advance/retreat
- Handles books built for Arabic: six font choices (five self-hosted families,
  including Thmanyah Serif Display, plus the system font), size and line-spacing
  controls, and reading position saved per book
- Pinch zoom preserves full-book vertical scrolling; the lock button limits
  horizontal panning without blocking vertical reading
- **Text highlights** in six colours with undo/redo and an eraser, stored on-device
- Repairs EPUBs produced by PDF converters that store Arabic as visual-order
  presentation forms (the classic "disconnected letters" bug)

**PDF** (native rendering with pdf.js)
- Lazy canvas rendering, continuous scrolling, fit-width pages
- Continuous **pinch-to-zoom** (0.7×–3.0×) with instant preview and crisp re-render
- Single tap on the sides = move a few lines, double tap = next page,
  middle tap = immersive mode (hides the bars)
- **Hard horizontal lock**: freeze the view sideways and read with taps only
- **Marker highlights**: draw translucent rounded rectangles on any page (works
  on scans too) with touch, mouse or pen, six colours, a floating toolbar with
  eraser and undo/redo, stored on-device

**Highlighter shortcuts (EPUB & PDF):** `H` toggles marker mode, `1`–`6` choose
a colour, `E` toggles the eraser, `Esc` exits, and `Ctrl+Z` / `Ctrl+Shift+Z`
undo/redo. Plain taps never delete a highlight; only the explicit eraser does.

**Library & app**
- **Bookshelf library**: each book shows a cover under which its title sits.
  Covers are extracted automatically from EPUB metadata / the first PDF page
  (with generated placeholder art as fallback), and the title, author and cover
  are editable from the shelf's ••• menu
- **Landing page** for an empty library with a clear "add your first book" CTA
- **Installable PWA**: web manifest and icons, an in-app install guide tailored
  to iOS Safari, Android Chrome and desktop, and a native install prompt when
  the browser offers one
- Local library in IndexedDB with persistent-storage request
- Works fully offline (service worker precaches the shell, manifest, icons,
  vendor libraries and reading fonts)
- Light, sepia and dark themes with a one-tap cycle button; Arabic UI, RTL
  throughout, custom confirm dialogs and toasts instead of browser alerts

| Landing | Library | Edit book |
|---|---|---|
| ![Landing](docs/screenshots/landing.png) | ![Library](docs/screenshots/library.png) | ![Edit](docs/screenshots/edit.png) |

| EPUB reader | PDF reader | Install guide |
|---|---|---|
| ![EPUB](docs/screenshots/reader-epub.png) | ![PDF](docs/screenshots/reader-pdf.png) | ![Install](docs/screenshots/install.png) |

## Quick start

There is **no build step** — it is a static site.

```bash
npm install           # only needed for the test suite (puppeteer)
npm run dev           # serves ./public on http://localhost:5173
npm run dev -- --host # also prints LAN URLs for other devices
```

`--host` listens on all interfaces and prints the available localhost and IPv4
LAN URLs. `npm run dev --host` also works with current npm, but npm may warn about
an unknown cli config; the `--` form passes the flag directly to the server.
Use either form only on trusted networks — the dev server has no authentication.
Without the flag, the server remains localhost-only.

Any static server works:

```bash
python3 -m http.server -d public 5173
```

Then open the URL, press «إضافة كتاب» and pick an `.epub` or `.pdf` from your
device. Everything stays in the browser — you can turn Wi-Fi off and keep
reading. Open the install guide from the topbar or landing page to add Reader
to your home screen (iOS Safari: Share → Add to Home Screen; Android Chrome:
Install app; desktop Chrome/Edge: install icon in the address bar).

## How your data is stored

| Data | Where |
|---|---|
| Books (file + title, author, extracted cover) | IndexedDB `reader` → `books` |
| Reading position and percent | IndexedDB → `progress` |
| Highlights (PDF rectangles and EPUB annotations) | IndexedDB → `highlights` |
| Font/size/theme settings | `localStorage` (`readerSettings`) |

`navigator.storage.persist()` is requested on the first import so the browser
does not evict your library. Clearing site data deletes the library — export
your files if you need backups.

## Project layout

```
public/               the app (no build step)
  index.html          markup: landing/library, reader, sheets, modals, highlights
  app.js              all logic: storage, covers, EPUB & PDF readers, gestures
  style.css           themes and layout, bookshelf, RTL
  fonts/              self-hosted reading fonts, shared with EPUB iframes
  manifest.json       PWA manifest (standalone, icons, theme colours)
  icons/              app icons: SVG source + PNG 192/512/maskable/apple-touch
  sw.js               offline shell cache (incl. manifest, icons + fonts)
  vendor/             pdf.js, epub.js, JSZip (self-hosted for offline use)
tests/
  serve.mjs           dependency-free static server
  fixtures.mjs        generates synthetic EPUB/PDF test books
  e2e.mjs             browser smoke tests (puppeteer)
  icons.mjs           regenerates public/icons PNGs from the SVG source
  screenshots.mjs     regenerates docs/screenshots
docs/architecture.md  how the reader works internally
```

## Testing

```bash
npm test
```

Runs a syntax check and a real-browser suite: importing an EPUB and a PDF,
reading text, canvas rendering, tap/pinch gestures, zoomed EPUB scrolling and
both horizontal lock modes, drawing and undoing highlights, and persistence
across reloads. The fixture
books are generated locally, so no copyrighted files are involved.

`npm run icons` regenerates `public/icons/` from the inline SVG source, and
`npm run screenshots` refreshes `docs/screenshots/`.

## Browser support

Recent Chrome, Edge and Safari on desktop, and Chrome/Safari on Android and
iOS. Requires IndexedDB, service workers, `Intl.Segmenter` and canvas.

## Known limitations

- Highlights on PDFs are **rectangles** (marker style). Text selection is not
  available on scanned pages, which is most of the Arabic PDFs this was built for.
- EPUB covers are only extracted when the archive declares one in its OPF
  package (books without a declared cover fall back to generated cover art).
- The UI is Arabic-only for now; the code is not localized.

## Roadmap

- Optional table of contents / bookmarks
- Reading statistics and finished-book shelf
- UI localization (Arabic/English)
- Optional OCR import for scanned PDFs (bring your own endpoint)

## Contributing

Contributions are very welcome — see [CONTRIBUTING.md](CONTRIBUTING.md) and the
[Code of Conduct](CODE_OF_CONDUCT.md). Good first issues are labelled
`good first issue`.

## License

MIT — see [LICENSE](LICENSE). Bundled libraries and their licenses are listed in
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
