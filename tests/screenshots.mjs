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
await page.waitForSelector("#bookList .empty");
await sleep(900);
await page.screenshot({ path: OUT + "landing.png" });

// Install guide (opened from the landing CTA)
await page.evaluate(() => document.querySelector("[data-install]").click());
await sleep(600);
await page.screenshot({ path: OUT + "install.png" });
await page.keyboard.press("Escape");
await sleep(400);

await (await page.$("#fileInput")).uploadFile(EPUB_PATH);
await sleep(800);
await (await page.$("#fileInput")).uploadFile(PDF_PATH);
await sleep(1000);
await (await page.$("#fileInput")).uploadFile(EPUB_PATH);
// let the PDF page-1 cover extraction land before shooting the shelf
await page.waitForSelector(".book .cover-img", { timeout: 20000 }).catch(() => {});
await page.waitForFunction(() => !document.querySelector("#toasts .toast"), { timeout: 6000 }).catch(() => {});
await sleep(700);
await page.screenshot({ path: OUT + "library.png" });

// Edit sheet (title + cover)
await page.evaluate(() => document.querySelector(".book [data-more]").click());
await sleep(700);
await page.screenshot({ path: OUT + "edit.png" });
await page.keyboard.press("Escape");
await sleep(400);

// EPUB reader (oldest-first: find the sample epub by its placeholder cover)
await page.evaluate(() => {
  const card = [...document.querySelectorAll(".book")]
    .find((el) => el.querySelector(".cover-art"));
  card.querySelector(".meta").click();
});
await page.waitForSelector("#viewer iframe", { timeout: 25000 });
await sleep(4000);
await page.screenshot({ path: OUT + "reader-epub.png" });
await page.evaluate(() => document.querySelector("#backBtn").click());
await sleep(700);

// PDF reader with the highlighter toolbar open and two marks drawn
await page.evaluate(() => {
  const card = [...document.querySelectorAll(".book")]
    .find((el) => el.querySelector(".cover-img"));
  card.querySelector(".meta").click();
});
await page.waitForSelector(".pdf-page canvas", { timeout: 30000 });
await sleep(1500);
await page.click("#markerBtn");
await sleep(300);
const cdp = await page.createCDPSession();
const stroke = async (x0, y0, x1, y1) => {
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: x0, y: y0 }] });
  for (let k = 1; k <= 4; k++) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x0 + (x1 - x0) * k / 4, y: y0 + (y1 - y0) * k / 4 }] });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await sleep(250);
};
await stroke(60, 170, 320, 196);
await page.evaluate(() => document.querySelector('.hl-dot[data-color="green"]').click());
await sleep(120);
await stroke(70, 320, 280, 344);
await sleep(400);
await page.screenshot({ path: OUT + "reader-pdf.png" });

await browser.close();
server.close();
console.log("screenshots written to docs/screenshots/");
