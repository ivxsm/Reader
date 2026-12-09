/* Regenerates docs/screenshots/*.png from the synthetic fixtures.
   Usage: node tests/screenshots.mjs   (needs `npm install` once) */
import puppeteer from "puppeteer";
import { serve } from "./serve.mjs";
import { ensureFixtures, EPUB_PATH, PDF_PATH } from "./fixtures.mjs";
import { fileURLToPath } from "node:url";

const OUT = fileURLToPath(new URL("../docs/screenshots/", import.meta.url));
await ensureFixtures();
const { server, port } = await serve(0);
const browser = await puppeteer.launch({ headless: "new" });
const page = await browser.newPage();
await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "networkidle2" });
await page.waitForSelector("#bookList");
await (await page.$("#fileInput")).uploadFile(EPUB_PATH);
await sleep(800);
await (await page.$("#fileInput")).uploadFile(PDF_PATH);
await sleep(1200);
await page.screenshot({ path: OUT + "library.png" });

// EPUB reader (list is newest-first, so the epub added first is index 1)
await page.$$eval(".book .meta", (els) => els[1].click());
await page.waitForSelector("#viewer iframe", { timeout: 25000 });
await sleep(4000);
await page.screenshot({ path: OUT + "reader-epub.png" });
await page.evaluate(() => document.querySelector("#backBtn").click());
await sleep(700);

// PDF reader with a marker highlight
await page.$$eval(".book .meta", (els) => els[0].click()); // the pdf
await page.waitForSelector(".pdf-page canvas", { timeout: 30000 });
await sleep(1500);
await page.click("#markerBtn");
await sleep(300);
const cdp = await page.createCDPSession();
await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 60, y: 170 }] });
for (let k = 1; k <= 4; k++) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: 60 + 260 * k / 4, y: 170 + 26 * k / 4 }] });
await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
await sleep(400);
await page.screenshot({ path: OUT + "reader-pdf.png" });

await browser.close();
server.close();
console.log("screenshots written to docs/screenshots/");
