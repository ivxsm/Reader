# Reader

An **offline-first Arabic EPUB & PDF reader** that runs entirely in the browser.
Books, reading position, settings and highlights never leave the device — there
is no server, no account, and no upload.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

## Features

**EPUB**
- Continuous vertical scrolling like the PDF reader, RTL-correct tap zones
  (left = advance a screen in Arabic), horizontal swipe to advance/retreat
- Handles books built for Arabic: font, size and line-spacing controls,
  reading position saved per book
- Repairs EPUBs produced by PDF converters that store Arabic as visual-order
  presentation forms (the classic "disconnected letters" bug)

**PDF** (native rendering with pdf.js)
- Lazy canvas rendering, continuous scrolling, fit-width pages
- Continuous **pinch-to-zoom** (0.7×–3.0×) with instant preview and crisp re-render
- Single tap on the sides = move a few lines, double tap = next page,
  middle tap = immersive mode (hides the bars)
- **Hard horizontal lock**: freeze the view sideways and read with taps only
- **Marker highlights**: draw translucent rectangles on any page (works on
  scans too), four colours, stored on-device, undo with the button or Ctrl+Z

**Everywhere**
- Local library in IndexedDB with persistent-storage request
- Installable / works fully offline (service worker caches the app shell)
- Light, sepia and dark themes; Arabic UI, RTL throughout

| Library | EPUB reader | PDF reader |
|---|---|---|
| ![Library](docs/screenshots/library.png) | ![EPUB](docs/screenshots/reader-epub.png) | ![PDF](docs/screenshots/reader-pdf.png) |

## Quick start

There is **no build step** — it is a static site.

```bash
npm install      # only needed for the test suite (puppeteer)
npm run dev      # serves ./public on http://localhost:5173
```

Any static server works:

```bash
python3 -m http.server -d public 5173
```

Then open the URL, press «إضافة كتاب» and pick an `.epub` or `.pdf` from your
device. Everything stays in the browser — you can turn Wi-Fi off and keep
reading.

## How your data is stored

| Data | Where |
|---|---|
| Books (the files) | IndexedDB `reader` → `books` |
| Reading position | IndexedDB → `progress` |
| Highlights | IndexedDB → `highlights` |
| Font/size/theme settings | `localStorage` (`readerSettings`) |

`navigator.storage.persist()` is requested on the first import so the browser
does not evict your library. Clearing site data deletes the library — export
your files if you need backups.

## Project layout

```
public/               the app (no build step)
  index.html          markup: library, reader, settings sheet, marker bar
  app.js              all logic: storage, EPUB & PDF readers, gestures
  style.css           themes and layout, RTL
  sw.js               offline shell cache
  vendor/             pdf.js, epub.js, JSZip (self-hosted for offline use)
tests/
  serve.mjs           dependency-free static server
  fixtures.mjs        generates synthetic EPUB/PDF test books
  e2e.mjs             browser smoke tests (puppeteer)
docs/architecture.md  how the reader works internally
```

## Testing

```bash
npm test
```

Runs a syntax check and a real-browser suite: importing an EPUB and a PDF,
reading text, canvas rendering, tap/pinch gestures, the horizontal lock,
drawing and undoing highlights, and persistence across reloads. The fixture
books are generated locally, so no copyrighted files are involved.

## Browser support

Recent Chrome, Edge and Safari on desktop, and Chrome/Safari on Android and
iOS. Requires IndexedDB, service workers, `Intl.Segmenter` and canvas.

## Known limitations

- Highlights on PDFs are **rectangles** (marker style). Text selection is not
  available on scanned pages, which is most of the Arabic PDFs this was built for.
- EPUB text highlighting is not implemented yet.
- The UI is Arabic-only for now; the code is not localized.
- Google Fonts are loaded from the network; offline falls back to system fonts.

## Roadmap

- EPUB text highlighting (epub.js CFI annotations)
- Optional table of contents / bookmarks
- Web app manifest and icons for a true installed PWA
- UI localization (Arabic/English)
- Optional OCR import for scanned PDFs (bring your own endpoint)

## Contributing

Contributions are very welcome — see [CONTRIBUTING.md](CONTRIBUTING.md) and the
[Code of Conduct](CODE_OF_CONDUCT.md). Good first issues are labelled
`good first issue`.

## License

MIT — see [LICENSE](LICENSE). Bundled libraries and their licenses are listed in
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
