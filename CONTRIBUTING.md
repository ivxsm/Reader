# Contributing to Aura Reader

Thanks for helping! This is a small, deliberately dependency-free codebase: one
HTML file, one JS file, one CSS file, and three vendored libraries.

## Setup

```bash
git clone <your fork>
cd aura-reader
npm install          # test tooling only (puppeteer + jszip)
npm run dev          # http://localhost:5173
```

No bundler, no transpiler, no framework. Edit `public/*` and reload the page.
Use `python3 -m http.server -d public` if you prefer.

## Before you open a PR

```bash
npm test
```

It must be green. The suite drives a real headless browser and covers the parts
that break most often — EPUB text, PDF canvas rendering, gestures, the
horizontal lock, highlights and persistence.

## Bumping asset versions (important)

Assets are cache-busted with a query string and the service worker pins the same
versions:

1. `public/index.html` → `style.css?v=NN` / `app.js?v=NN`
2. `public/sw.js` → `CACHE` name, `SHELL` entries, and the offline fallback path
3. `APP_VERSION` at the top of `public/app.js` (it is shown in the reader footer)

Bump all four together whenever you change `app.js`, `style.css` or the shell,
otherwise returning visitors keep the old file for hours.

## Code guidelines

- **Relative paths only.** The site must work from a subdirectory (GitHub
  Pages project sites). Never use `/app.js`-style absolute paths.
- **Arabic-first.** Keep `dir="rtl"` assumptions intact; test with Arabic text,
  both EPUB and PDF.
- **No new runtime dependencies.** Libraries are vendored in `public/vendor/`
  so the app works offline; ask in an issue before adding one.
- **No network calls.** Books, progress and highlights stay on the device —
  PRs that upload user data will be rejected.
- Keep the `pdf.js` worker URL (`vendor/pdf.worker.min.js`) and vendored license
  headers untouched.
- Match the existing style: small functions, comments only where the reason is
  non-obvious (gesture math, PDF layout, IndexedDB transactions).

## Testing gestures by hand

Use mobile emulation in DevTools (390×844, touch). Multi-touch pinch needs a
real device or the CDP helpers used in `tests/e2e.mjs`.

## Commit and PR conventions

- Small, focused PRs; one topic per PR.
- Imperative commit subjects (`fix: keep PDF zoom anchor while pinching`).
- Describe *what broke* and *how you verified it* in the PR body.
- Screenshots/GIFs for UI changes are strongly appreciated.
- By contributing you agree your work is licensed under the project's MIT
  license.

## Reporting bugs

Open an issue with: device + browser version, EPUB or PDF (a page range is
enough — never upload a whole copyrighted book), steps to reproduce, and what
you expected. If the book is copyrighted, describe it instead of sharing.
