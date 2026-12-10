# Third-party notices

Reader bundles the following libraries in `public/vendor/` so the app can
work offline. Their license headers are kept intact — do not strip them.

| Library | Version | License | Project |
|---|---|---|---|
| MuPDF.js | 1.28.6 | AGPL-3.0-or-later | https://github.com/ArtifexSoftware/mupdf.js |
| epub.ts (maintained epub.js rewrite) | 0.7.4 | BSD-2-Clause | https://github.com/likecoin/epub.ts |
| JSZip | 3.10.1 | MIT | https://github.com/Stuk/jszip |

Fonts are loaded from Google Fonts at runtime (Amiri, Noto Naskh Arabic,
Tajawal, Reem Kufi), each under the SIL Open Font License. When the device is
offline the fonts fall back to system Arabic fonts.

The license text of each bundled library is available in its upstream
repository; the full texts are reproduced in `public/vendor/` headers or can be
regenerated with the versions above.
