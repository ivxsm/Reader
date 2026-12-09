# Third-party notices

Aura Reader bundles the following libraries in `public/vendor/` so the app can
work offline. Their license headers are kept intact — do not strip them.

| Library | Version | License | Project |
|---|---|---|---|
| pdf.js | 3.11.174 | Apache-2.0 | https://github.com/mozilla/pdf.js |
| epub.js | 0.3.93 | BSD-3-Clause | https://github.com/futurepress/epub.js |
| JSZip | 3.10.1 | MIT | https://github.com/Stuk/jszip |

Fonts are loaded from Google Fonts at runtime (Amiri, Noto Naskh Arabic,
Tajawal, Reem Kufi), each under the SIL Open Font License. When the device is
offline the fonts fall back to system Arabic fonts.

The license text of each bundled library is available in its upstream
repository; the full texts are reproduced in `public/vendor/` headers or can be
regenerated with the versions above.
