# Third-party notices

Reader bundles the following libraries in `public/vendor/` so the app can
work offline. Their license headers are kept intact — do not strip them.

| Library | Version | License | Project |
|---|---|---|---|
| pdf.js | 6.5.438 (legacy build) | Apache-2.0 | https://github.com/mozilla/pdf.js |
| epub.ts (maintained epub.js rewrite) | 0.7.4 | BSD-2-Clause | https://github.com/likecoin/epub.ts |
| JSZip | 3.10.1 | MIT | https://github.com/Stuk/jszip |

## Reading fonts

The reading fonts are self-hosted in `public/fonts/` and loaded by both the
app and every EPUB chapter iframe, including when the device is offline.

| Family | Included styles | License | Source |
|---|---|---|---|
| Amiri | Regular, Bold, Italic | SIL Open Font License 1.1 | https://github.com/google/fonts/tree/main/ofl/amiri |
| Noto Naskh Arabic | Regular, Medium, Bold | SIL Open Font License 1.1 | https://github.com/google/fonts/tree/main/ofl/notonaskharabic |
| Reem Kufi | Regular, Bold | SIL Open Font License 1.1 | https://github.com/google/fonts/tree/main/ofl/reemkufi |
| Tajawal | Regular, Medium, Bold | SIL Open Font License 1.1 | https://github.com/google/fonts/tree/main/ofl/tajawal |
| Thmanyah Serif Display | Light, Regular, Medium, Bold, Black | Thmanyah font license; redistribution and embedding permission confirmed by the project owner | https://font.thmanyah.com |

The Google font files are unmodified files served by Google Fonts. The five
Thmanyah OTFs are also unmodified; their embedded copyright and license name
tables are preserved. Full license texts and notices are in
`public/fonts/licenses/`.

The license text of each bundled library is available in its upstream
repository; the full texts are reproduced in `public/vendor/` headers or can be
regenerated with the versions above.
