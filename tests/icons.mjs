/* Regenerates the PWA icons in public/icons from inline SVG sources.
   Usage: node tests/icons.mjs   (needs `npm install` once) */
import puppeteer from "puppeteer";
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const OUT = fileURLToPath(new URL("../public/icons/", import.meta.url));
await mkdir(OUT, { recursive: true });

const GLYPH = `
  <g>
    <path d="M256 176c-34-26-80-36-124-33-11 1-20 10-20 21v170c0 12 10 22 23 21 42-4 85 5 121 26z" fill="url(#page)"/>
    <path d="M256 176c34-26 80-36 124-33 11 1 20 10 20 21v170c0 12-10 22-23 21-42-4-85 5-121 26z" fill="url(#page)"/>
    <path d="M256 176v205" stroke="#c9b58f" stroke-width="10" stroke-linecap="round"/>
    <g stroke="#b99f74" stroke-width="7" stroke-linecap="round" opacity=".72">
      <path d="M146 212c33-2 68 5 94 19"/>
      <path d="M146 260c33-2 68 5 94 19"/>
      <path d="M146 308c33-2 68 5 94 19"/>
      <path d="M366 212c-33-2-68 5-94 19"/>
      <path d="M366 260c-33-2-68 5-94 19"/>
      <path d="M366 308c-33-2-68 5-94 19"/>
    </g>
  </g>
  <path d="M304 122h58v112l-29-21-29 21z" fill="#ffd27a"/>
  <path d="M304 122h58v112l-29-21-29 21z" fill="none" stroke="#7d4416" stroke-opacity=".28" stroke-width="7" stroke-linejoin="round"/>
`;

const DEFS = `
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#d18c4a"/>
      <stop offset=".55" stop-color="#aa642d"/>
      <stop offset="1" stop-color="#7a4215"/>
    </linearGradient>
    <linearGradient id="page" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#fffaf1"/>
      <stop offset="1" stop-color="#efdfc3"/>
    </linearGradient>
    <radialGradient id="glow" cx=".28" cy=".12" r=".95">
      <stop offset="0" stop-color="#fff" stop-opacity=".3"/>
      <stop offset=".6" stop-color="#fff" stop-opacity="0"/>
    </radialGradient>
  </defs>
`;

const svg = (inner) => `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">${DEFS}${inner}</svg>`;

/* Standard icon: full-bleed rounded background, glyph fills most of the tile. */
const ICON_SVG = svg(`<rect width="512" height="512" rx="112" fill="url(#bg)"/><rect width="512" height="512" rx="112" fill="url(#glow)"/>${GLYPH}`);
/* Maskable: full-bleed square background, glyph safely inside the 80% circle. */
const MASKABLE_SVG = svg(`<rect width="512" height="512" fill="url(#bg)"/><rect width="512" height="512" fill="url(#glow)"/><g transform="translate(256 256) scale(.72) translate(-256 -256)">${GLYPH}</g>`);

await writeFile(OUT + "icon.svg", ICON_SVG + "\n");

const browser = await puppeteer.launch({ headless: "new" });
const page = await browser.newPage();
const render = async (source, size, file) => {
  await page.setViewport({ width: size, height: size, deviceScaleFactor: 1 });
  const dataUrl = "data:image/svg+xml;base64," + Buffer.from(source).toString("base64");
  await page.setContent(
    `<style>html,body{margin:0;background:transparent}img{display:block;width:100vw;height:100vh}</style><img src="${dataUrl}">`,
    { waitUntil: "load" }
  );
  await page.screenshot({ path: OUT + file, omitBackground: true });
};

await render(ICON_SVG, 192, "icon-192.png");
await render(ICON_SVG, 512, "icon-512.png");
await render(MASKABLE_SVG, 512, "icon-maskable-512.png");
// iOS masks the corners itself, so the touch icon is a full-bleed square.
await render(MASKABLE_SVG, 180, "apple-touch-icon.png");

await browser.close();
console.log("icons written to public/icons/");
