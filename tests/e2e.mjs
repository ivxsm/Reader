/* End-to-end smoke tests: a real browser drives the reader through the
   things that break most often (EPUB text, PDF canvas, gestures, markers).
   Run with: npm test */
import puppeteer from "puppeteer";
import { serve } from "./serve.mjs";
import { ensureFixtures, EPUB_PATH, STYLED_EPUB_PATH, BROKEN_EPUB_PATH, PDF_PATH } from "./fixtures.mjs";

let passed = 0, failed = 0;
const check = (name, ok, extra = "") => {
  if (ok) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name} ${extra}`); }
};

await ensureFixtures();
const { server, port } = await serve(0);
const browser = await puppeteer.launch({
  headless: "new",
  args: process.env.CI ? ["--no-sandbox", "--disable-dev-shm-usage"] : [],
});
const page = await browser.newPage();
await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
page.on("console", (m) => {
  if (m.type() !== "error") return;
  // benign: the epub iframe opts out of the unload permission, and the
  // browser probes /favicon.ico which this static site does not ship
  if (/404|Permissions policy/.test(m.text())) return;
  errors.push(m.text());
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cdp = await page.createCDPSession();
const framesText = async () => {
  let best = "";
  for (const f of page.frames()) {
    if (f === page.mainFrame()) continue;
    try { const t = await f.evaluate(() => document.body.innerText); if (t.length > best.length) best = t; } catch {}
  }
  return best;
};
const drag = async (x0, y0, x1, y1) => {
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: x0, y: y0 }] });
  for (let k = 1; k <= 4; k++) {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x0 + (x1 - x0) * k / 4, y: y0 + (y1 - y0) * k / 4 }] });
  }
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await sleep(400);
};

try {
  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "networkidle2" });
  await page.waitForSelector("#bookList", { timeout: 15000 });

  console.log("library");
  check("app boots with an empty local library", await page.evaluate(() => !!document.querySelector("#bookList .empty")));
  check("version badge rendered", /\d/.test(await page.$eval("#ver", (e) => e.textContent)));
  check("asset version is single-sourced (__READER_V__ matches tags)",
    await page.evaluate(() => {
      const v = window.__READER_V__;
      return !!v
        && document.querySelector('link[rel="stylesheet"]').href.includes("v=" + v)
        && document.querySelector('#ver').textContent === "v" + v;
    }));

  console.log("epub");
  await (await page.$("#fileInput")).uploadFile(EPUB_PATH);
  await page.waitForSelector(".book", { timeout: 15000 });
  check("added epub appears in the library", (await page.$$eval(".book .title", (e) => e.map((x) => x.textContent))).length === 1);
  await page.click(".book .meta");
  await page.waitForSelector("#viewer iframe", { timeout: 25000 });
  await sleep(3500);
  const text = await framesText();
  check("epub text renders (Arabic)", text.includes("الفصل") && text.length > 500, `len=${text.length}`);

  console.log("epub gestures");
  const epubPct = () => page.$eval("#percent", (e) => parseInt(e.textContent, 10));
  const pct0 = await epubPct();
  // tap the left third of the screen inside the epub iframe
  await page.touchscreen.tap(40, 400);
  await sleep(1200);
  const pct1 = await epubPct();
  check("epub tap on the left advances the page", pct1 > pct0, `${pct0} -> ${pct1}`);

  // vertical drag must natively scroll the continuous container (the
  // paginated flow this replaced ignored vertical drags entirely)
  const epubTop = () => page.$eval("#viewer .epub-container", (e) => e.scrollTop);
  // After the tap above the book sits near the end (a tap advances a full
  // viewport), so drag finger-down first: there is guaranteed room upward.
  const etop0 = await epubTop();
  await drag(195, 200, 195, 600);
  const etop1 = await epubTop();
  check("epub vertical drag scrolls the page", etop1 < etop0 - 150, `${Math.round(etop0)} -> ${Math.round(etop1)}`);
  await drag(195, 600, 195, 200);
  const etop2 = await epubTop();
  check("epub vertical drag back down scrolls back", etop2 > etop1 + 150, `${Math.round(etop1)} -> ${Math.round(etop2)}`);

  // iPad-size viewport: a vertical drag starting on chapter text inside
  // the epub iframe must scroll (WebKit does not latch iframe touch
  // scrolls to the parent, so the app drives the container itself).
  await page.setViewport({ width: 820, height: 1180, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  await sleep(600);
  const ipadTop0 = await epubTop();
  await drag(410, 700, 410, 300);
  const ipadTop1 = await epubTop();
  check("epub vertical drag scrolls on an iPad-size viewport", ipadTop1 > ipadTop0 + 150, `${Math.round(ipadTop0)} -> ${Math.round(ipadTop1)}`);
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
  await sleep(600);

  // two-finger pinch over the same iframe scales the epub container
  const pinch = async (cx, cy, from, to) => {
    const pts = (d) => [{ x: cx - d / 2, y: cy }, { x: cx + d / 2, y: cy }];
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: pts(from) });
    for (let k = 1; k <= 6; k++) {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: pts(from + (to - from) * k / 6) });
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await sleep(500);
  };
  await pinch(195, 400, 90, 240);
  const scaled = await page.$eval("#viewer .epub-container", (e) => e.style.transform);
  check("epub pinch zooms the page", /scale\(([\d.]+)\)/.test(scaled) && Number(/scale\(([\d.]+)\)/.exec(scaled)[1]) > 1.1, scaled || "no transform");

  console.log("epub zoom scrolling and lock");
  check("epub lock button is visible", await page.$eval("#lockBtn", (e) => !e.hidden && getComputedStyle(e).display !== "none"));
  const zoomScrollState = () => page.evaluate(() => {
    const b = document.querySelector("#viewer .epub-container"), v = document.querySelector("#viewer");
    return {
      top: b.scrollTop, max: b.scrollHeight - b.clientHeight,
      boxHeight: b.getBoundingClientRect().height, viewerHeight: v.clientHeight,
      x: epubState.zoom.x, scale: epubState.zoom.s, lockX: epubState.lockX,
      transform: b.style.transform,
    };
  });
  // Earlier gesture checks leave the book near its end; start this regression
  // with a full downward range so it measures scrolling rather than that setup.
  await page.evaluate(() => { const b = document.querySelector("#viewer .epub-container"); if (b) b.scrollTop = 0; });
  await sleep(500);
  const zoom0 = await zoomScrollState();
  await drag(195, 700, 195, 200);
  const zoom1 = await zoomScrollState();
  check("epub zoomed drag uses the real vertical scroll range",
    zoom0.max > 0 && Math.abs(zoom0.boxHeight - zoom0.viewerHeight) < 2 && zoom1.top > zoom0.top + 50,
    JSON.stringify({ before: zoom0, after: zoom1 }));

  await page.evaluate(() => document.querySelector("#lockBtn").click());
  const locked0 = await zoomScrollState();
  await drag(300, 400, 100, 400);
  const locked1 = await zoomScrollState();
  await drag(195, 700, 195, 200);
  const locked2 = await zoomScrollState();
  const lockPressed = await page.$eval("#lockBtn", (e) => e.getAttribute("aria-pressed"));
  check("epub lock blocks horizontal pan but not vertical scrolling",
    lockPressed === "true" && locked2.lockX && locked1.x === locked0.x && locked2.top > locked1.top + 50,
    JSON.stringify({ locked0, locked1, locked2, lockPressed }));

  // Keep the lock on while repeatedly dragging toward the end. This used to
  // stop after one viewport with scrollTop stuck at zero.
  const zoomDrag = async () => {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 195, y: 750 }] });
    for (let k = 1; k <= 4; k++) {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: 195, y: 750 - 600 * k / 4 }] });
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await sleep(50);
  };
  let bottom = locked2;
  for (let i = 0; i < 30 && bottom.top < bottom.max - 2; i++) {
    await zoomDrag();
    bottom = await zoomScrollState();
  }
  check("epub zoomed scrolling reaches the end of the book",
    bottom.max > 0 && bottom.top > locked2.top && bottom.top >= bottom.max - 2,
    JSON.stringify(bottom));

  await page.evaluate(() => document.querySelector("#lockBtn").click());
  await pinch(195, 400, 240, 90);
  await page.evaluate(() => { const b = document.querySelector("#viewer .epub-container"); if (b) b.scrollTop = 0; });
  await sleep(500);
  const reset = await zoomScrollState();
  check("epub zoom out restores the normal scrollport",
    Math.abs(reset.scale - 1) < 0.01 && reset.transform === "" && Math.abs(reset.boxHeight - reset.viewerHeight) < 2,
    JSON.stringify(reset));

  console.log("epub markers");
  await page.evaluate(() => document.querySelector("#markerBtn").click());
  await sleep(300);
  const selected = await page.evaluate(() => {
    const d = document.querySelector("#viewer iframe").contentDocument;
    const w = d.createTreeWalker(d.body, NodeFilter.SHOW_TEXT);
    let t = w.nextNode();
    while (t && t.nodeValue.trim().length < 60) t = w.nextNode();
    if (!t) return false;
    const r = d.createRange();
    r.setStart(t, 5); r.setEnd(t, Math.min(60, t.nodeValue.length));
    const sel = d.getSelection(); sel.removeAllRanges(); sel.addRange(r);
    d.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    return true;
  });
  await sleep(900);
  const rects = await page.$$eval("#viewer svg rect", (e) => e.length);
  check("epub marks selected text", selected && rects > 0, `rects=${rects}`);
  await page.evaluate(() => document.querySelector("#hlUndo").click());
  await sleep(600);
  check("epub undo removes the mark", (await page.$$eval("#viewer svg rect", (e) => e.length)) === 0);
  await page.evaluate(() => document.querySelector("#hlDone").click());

  await page.evaluate(() => document.querySelector("#backBtn").click());
  await sleep(600);

  console.log("epub with a dangling spine itemref");
  await (await page.$("#fileInput")).uploadFile(BROKEN_EPUB_PATH);
  await page.waitForFunction(() => document.querySelectorAll(".book").length >= 2, { timeout: 15000 });
  await page.evaluate(() => {
    const card = [...document.querySelectorAll(".book")]
      .find((el) => el.querySelector(".title").textContent.includes("broken-spine"));
    card.querySelector(".meta").click();
  });
  await sleep(3500);
  const brokenText = await framesText();
  const brokenMsg = await page.evaluate(() => {
    const e = document.querySelector("#viewer .loading.error");
    return e ? e.textContent.trim() : "";
  });
  check("epub with a dangling spine itemref still renders",
    brokenText.includes("الفصل") && !brokenMsg, `len=${brokenText.length} msg=${brokenMsg.slice(0, 40)}`);
  await page.evaluate(() => document.querySelector("#backBtn").click());
  await sleep(600);

  console.log("pdf");
  const priorBookIds = await page.$$eval(".book", (els) => els.map((el) => el.dataset.id));
  await (await page.$("#fileInput")).uploadFile(PDF_PATH);
  await page.waitForFunction((ids) => [...document.querySelectorAll(".book")]
    .some((el) => !ids.includes(el.dataset.id)), { timeout: 20000 }, priorBookIds);
  await page.evaluate((ids) => {
    const card = [...document.querySelectorAll(".book")].find((el) => !ids.includes(el.dataset.id));
    card.querySelector(".meta").click();
  }, priorBookIds);
  await page.waitForSelector(".pdf-page canvas", { timeout: 30000 });
  await sleep(1200);
  check("pdf pages are laid out", (await page.$$eval(".pdf-page", (e) => e.length)) === 20);
  check("pdf pages render to canvas", (await page.$$eval(".pdf-page canvas", (e) => e.length)) > 0);
  // Step-1 pipeline: after settling on page 1 the next pages are already
  // rendered (full ahead, low further ahead), not blank placeholders.
  await sleep(2500);
  const ahead = await page.$$eval(".pdf-page canvas", (els) => els.slice(0, 6).map((c) => c.width));
  check("pdf renders pages ahead of the reading position", ahead.slice(0, 4).every((w) => w > 0), JSON.stringify(ahead));
  // The canvas must contain real ink, not just have dimensions (guards the
  // pdf.js v6 ESM/renderer-worker migration against blank-but-sized pages).
  const ink = await page.evaluate(() => {
    const c = document.querySelector(".pdf-page canvas");
    if (!c || !c.width) return 0;
    const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 16) { if (d[i] < 200 || d[i + 1] < 200 || d[i + 2] < 200) n++; }
    return n;
  });
  check("pdf page actually paints content (not blank)", ink > 200, `ink=${ink}`);

  console.log("pdf themes");
  const pdfLum = (n = 1) => page.evaluate((pageNo) => {
    const c = document.querySelector(`.pdf-page[data-page="${pageNo}"] canvas`);
    if (!c || !c.width || !c.height) return null;
    const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
    let total = 0, count = 0;
    for (let i = 0; i < d.length; i += 400) {
      total += (d[i] + d[i + 1] + d[i + 2]) / 3; count++;
    }
    return count ? total / count : null;
  }, n);
  const settlePdf = (n = 1) => page.waitForFunction((pageNo) => {
    const st = pdfState;
    return st && document.querySelector(`.pdf-page[data-page="${pageNo}"] canvas`)
      && !st.rendering.has(pageNo) && !st.dirty.has(pageNo);
  }, { timeout: 20000 }, n);
  const chooseTheme = async (theme) => {
    await page.evaluate((t) => document.querySelector(`[data-theme="${t}"]`).click(), theme);
    await settlePdf(1);
  };

  await chooseTheme("light");
  const lightLum = await pdfLum();
  await chooseTheme("dark");
  const darkLum = await pdfLum();
  await chooseTheme("sepia");
  const sepiaLum = await pdfLum();
  check("pdf settings chips retint existing pages",
    lightLum > 200 && darkLum < 100 && sepiaLum > 200 && sepiaLum < lightLum,
    `light=${lightLum} sepia=${sepiaLum} dark=${darkLum}`);

  // Safari can expose ctx.filter while ignoring it. Simulate that exact
  // failure rather than merely deleting the property, then verify real pixels.
  await page.evaluate(() => {
    const proto = CanvasRenderingContext2D.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, "filter");
    window.__restorePdfFilter = () => {
      if (descriptor) Object.defineProperty(proto, "filter", descriptor);
      else delete proto.filter;
      canvasFilterSupport = null;
    };
    Object.defineProperty(proto, "filter", {
      configurable: true, get() { return "none"; }, set(_value) {},
    });
    canvasFilterSupport = null;
  });
  await chooseTheme("dark");
  const fallbackSupport = await page.evaluate(() => supportsCanvasFilter());
  const fallbackDarkLum = await pdfLum();
  check("pdf dark mode works when canvas filters are ignored",
    fallbackSupport === false && fallbackDarkLum < 100,
    `supported=${fallbackSupport} lum=${fallbackDarkLum}`);
  await chooseTheme("sepia");
  const fallbackSepiaLum = await pdfLum();
  check("pdf sepia mode works when canvas filters are ignored",
    fallbackSepiaLum > 200 && fallbackSepiaLum < lightLum,
    `lum=${fallbackSepiaLum}`);
  await page.evaluate(() => window.__restorePdfFilter());
  await chooseTheme("light");

  // An offscreen page keeps its old raster until it is approached again;
  // the dirty flag must make that revisit render instead of returning early.
  await page.evaluate(() => renderPdfPage(8, true));
  await settlePdf(8);
  await chooseTheme("dark");
  const offscreenDirty = await page.evaluate(() => pdfState.dirty.has(8));
  await page.evaluate(() => { const st = pdfState; st.viewer.scrollTop = st.wraps[7].offsetTop - 4; });
  await settlePdf(8);
  const revisitedLum = await pdfLum(8);
  check("pdf retints dirty pages when they are revisited",
    offscreenDirty && revisitedLum < 100, `dirty=${offscreenDirty} lum=${revisitedLum}`);
  await page.evaluate(() => { pdfState.viewer.scrollTop = 0; });
  await sleep(500);
  await chooseTheme("light");

  // Hold one render's promise after pdf.js has painted it, change the theme,
  // and make sure the old promise cannot overwrite the newer theme raster.
  await page.evaluate(async () => {
    const st = pdfState;
    const getPage = st.doc.getPage.bind(st.doc);
    const pdfPage = await getPage(1);
    const render = pdfPage.render.bind(pdfPage);
    let delay = true;
    pdfPage.render = (params) => {
      const task = render(params);
      if (!delay) return task;
      delay = false;
      window.__pdfRaceStarted = true;
      return { promise: new Promise((resolve, reject) => {
        setTimeout(() => task.promise.then(resolve, reject), 1000);
      }) };
    };
    st.doc.getPage = (n) => n === 1 ? Promise.resolve(pdfPage) : getPage(n);
    window.__restorePdfRace = () => { st.doc.getPage = getPage; pdfPage.render = render; };
    st.renderedScale.delete(1);
    window.__pdfRace = renderPdfPage(1, true);
  });
  await page.waitForFunction(() => window.__pdfRaceStarted === true, { timeout: 5000 });
  await page.evaluate(() => document.querySelector('[data-theme="dark"]').click());
  await settlePdf(1);
  const raceLum = await pdfLum();
  const raceClean = await page.evaluate(() => !pdfState.rendering.has(1) && !pdfState.dirty.has(1));
  check("pdf theme changes during render cannot install a stale raster",
    raceLum < 100 && raceClean, `lum=${raceLum} clean=${raceClean}`);
  await page.evaluate(() => window.__restorePdfRace());
  await chooseTheme("light");

  console.log("gestures");
  const top0 = await page.evaluate(() => document.querySelector("#viewer").scrollTop);
  await page.touchscreen.touchStart(80, 400);
  await page.touchscreen.touchEnd();
  await sleep(900);
  const top1 = await page.evaluate(() => document.querySelector("#viewer").scrollTop);
  check("tap on the side advances a reading step", top1 - top0 > 300, `delta=${Math.round(top1 - top0)}`);

  await page.touchscreen.touchStart(195, 400);
  await page.touchscreen.touchEnd();
  await sleep(400);
  check("middle tap toggles immersive mode", await page.evaluate(() => document.querySelector("#reader").classList.contains("immersive")));
  await page.touchscreen.touchStart(195, 400);
  await page.touchscreen.touchEnd();
  await sleep(300);

  const w0 = await page.evaluate(() => Math.round(document.querySelector(".pdf-page").getBoundingClientRect().width));
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 120, y: 420 }, { x: 270, y: 420 }] });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: 80, y: 420 }, { x: 310, y: 420 }] });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await sleep(2000);
  const w1 = await page.evaluate(() => Math.round(document.querySelector(".pdf-page").getBoundingClientRect().width));
  check("pinch zooms the page", w1 > w0 + 20, `${w0} -> ${w1}`);

  // Raster budgets: iOS discards canvases over ~16.7M pixels, and a
  // retained set of full-res pages exhausts memory. After zooming, every
  // live canvas must fit the caps and the retained total stay bounded.
  await sleep(1200);
  const caps = await page.$$eval(".pdf-page canvas", (els) => els.map((c) => ({ w: c.width, h: c.height })));
  const totalPx = caps.reduce((a, c) => a + c.w * c.h, 0);
  check("pdf canvases stay within iOS canvas limits",
    caps.length > 0 && caps.every((c) => c.w <= 4096 && c.h <= 4096 && c.w * c.h <= 16777216),
    JSON.stringify(caps.slice(0, 3)));
  check("pdf retained canvas pixels are bounded", totalPx <= 48000000, `${Math.round(totalPx / 1e6)}MP in ${caps.length} canvases`);

  console.log("horizontal lock");
  await page.click("#lockBtn");
  await sleep(300);
  const lockedX = await page.evaluate(() => Math.round(document.querySelector("#viewer").scrollLeft));
  await drag(300, 500, 100, 520);
  const driftX = await page.evaluate(() => Math.round(document.querySelector("#viewer").scrollLeft));
  check("locked view does not drift sideways", driftX === lockedX, `${lockedX} -> ${driftX}`);
  await page.click("#lockBtn");
  await sleep(300);

  console.log("markers");
  await page.click("#markerBtn");
  await sleep(300);
  await drag(80, 300, 320, 330);
  check("drawing creates a highlight", (await page.$$eval(".hl-rect", (e) => e.length)) === 1);
  const hlCenter = await page.$eval(".hl-rect", (el) => {
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  await page.touchscreen.tap(hlCenter.x, hlCenter.y);
  await sleep(300);
  check("plain tap never deletes a highlight", (await page.$$eval(".hl-rect", (e) => e.length)) === 1);
  await page.click("#hlUndo");
  await sleep(400);
  check("undo removes the last highlight", (await page.$$eval(".hl-rect", (e) => e.length)) === 0);
  await page.click("#hlRedo");
  await sleep(400);
  check("redo restores the highlight", (await page.$$eval(".hl-rect", (e) => e.length)) === 1);
  await page.click("#hlUndo");
  await sleep(300);

  console.log("persistence");
  await page.reload({ waitUntil: "networkidle2" });
  await page.waitForSelector(".book", { timeout: 15000 });
  check("books survive a reload (IndexedDB)", (await page.$$eval(".book", (e) => e.length)) === 3);

  console.log("epub font size on a book with its own CSS");
  // styled.epub paragraphs set font-size/line-height in book CSS — the
  // reader setting must override them (it used to only restyle <body>,
  // which inheritance loses against, so +/− appeared to do nothing).
  await (await page.$("#fileInput")).uploadFile(STYLED_EPUB_PATH);
  await page.waitForFunction(() => document.querySelectorAll(".book").length >= 4, { timeout: 15000 });
  await page.evaluate(() => {
    const card = [...document.querySelectorAll(".book")]
      .find((el) => el.querySelector(".title").textContent.includes("styled"));
    card.querySelector(".meta").click();
  });
  await page.waitForSelector("#viewer iframe", { timeout: 25000 });
  await sleep(3500);
  const pFontSize = () => page.evaluate(() => {
    const d = document.querySelector("#viewer iframe").contentDocument;
    const p = d.querySelector("p");
    return p ? parseFloat(d.defaultView.getComputedStyle(p).fontSize) : NaN;
  });
  const fs0 = await pFontSize();
  await page.evaluate(() => document.querySelector("#settingsBtn").click());
  await sleep(300);

  console.log("epub font family");
  const epubFontState = (family) => page.evaluate(async (name) => {
    const d = document.querySelector("#viewer iframe").contentDocument;
    const p = d.querySelector("p"), h = d.querySelector("h1");
    let loaded = [];
    try { loaded = await d.fonts.load(`20px "${name}"`, "هذا نص تجريبي لفحص الخط"); } catch (e) {}
    const c = d.createElement("canvas").getContext("2d");
    c.font = `20px "${name}"`;
    return {
      paragraph: p ? d.defaultView.getComputedStyle(p).fontFamily : "",
      heading: h ? d.defaultView.getComputedStyle(h).fontFamily : "",
      loaded: loaded.map((f) => f.status),
      width: c.measureText("هذا نص تجريبي لفحص الخط").width,
      stylesheet: d.querySelector("link[data-reader-fonts]")?.href || "",
      links: d.querySelectorAll("link[data-reader-fonts]").length,
    };
  }, family);
  const amiriFont = await epubFontState("Amiri");
  await page.evaluate(() => document.querySelector('[data-font="thmanyah"]').click());
  await sleep(200);
  const thmanyahFont = await epubFontState("Thmanyah Serif Display");
  check("epub font chips apply real local fonts to paragraphs and headings",
    thmanyahFont.paragraph.includes("Thmanyah Serif Display")
      && thmanyahFont.heading.includes("Thmanyah Serif Display")
      && thmanyahFont.loaded.length > 0 && thmanyahFont.loaded.every((s) => s === "loaded")
      && thmanyahFont.stylesheet.includes("/fonts/fonts.css") && thmanyahFont.links === 1
      && Math.abs(thmanyahFont.width - amiriFont.width) > 1,
    JSON.stringify({ amiriWidth: amiriFont.width, thmanyahFont }));

  const thmanyahWeights = await page.evaluate(async () => {
    const d = document.querySelector("#viewer iframe").contentDocument;
    const result = {};
    for (const weight of [300, 400, 500, 700, 900]) {
      try {
        const faces = await d.fonts.load(`${weight} 20px "Thmanyah Serif Display"`, "هذا نص تجريبي");
        result[weight] = faces.length > 0 && faces.every((f) => f.status === "loaded");
      } catch (e) { result[weight] = false; }
    }
    return result;
  });
  check("all five Thmanyah weights load", Object.values(thmanyahWeights).every(Boolean), JSON.stringify(thmanyahWeights));

  await page.evaluate(() => document.querySelector('[data-font="tajawal"]').click());
  await sleep(200);
  const tajawalFont = await epubFontState("Tajawal");
  check("epub existing font choices also load inside iframes",
    tajawalFont.paragraph.includes("Tajawal") && tajawalFont.loaded.length > 0
      && tajawalFont.loaded.every((s) => s === "loaded")
      && Math.abs(tajawalFont.width - thmanyahFont.width) > 1,
    JSON.stringify(tajawalFont));
  await page.evaluate(() => document.querySelector('[data-font="amiri"]').click());
  await sleep(200);

  for (let i = 0; i < 4; i++) {
    await page.evaluate(() => document.querySelector('[data-step="size"][data-dir="1"]').click());
    await sleep(250);
  }
  const fs1 = await pFontSize();
  check("font-size + overrides the book's paragraph CSS", fs1 > fs0 + 2, `${fs0}px -> ${fs1}px`);
  for (let i = 0; i < 8; i++) {
    await page.evaluate(() => document.querySelector('[data-step="size"][data-dir="-1"]').click());
    await sleep(150);
  }
  const fs2 = await pFontSize();
  check("font-size − overrides the book's paragraph CSS", fs2 < fs1 - 4, `${fs1}px -> ${fs2}px`);
  // Regression: the line-height stepper used to collapse the value to 0
  // on the first click (misplaced parenthesis in the clamp), crushing
  // every line together with no way back.
  const pLineHeight = () => page.evaluate(() => {
    const d = document.querySelector("#viewer iframe").contentDocument;
    const p = d.querySelector("p");
    return p ? parseFloat(d.defaultView.getComputedStyle(p).lineHeight) : NaN;
  });
  const lh0 = await pLineHeight();
  await page.evaluate(() => document.querySelector('[data-step="line"][data-dir="1"]').click());
  await sleep(250);
  await page.evaluate(() => document.querySelector('[data-step="line"][data-dir="1"]').click());
  await sleep(250);
  const lhVal = await page.$eval("#lineHeightVal", (e) => parseFloat(e.textContent));
  const lh1 = await pLineHeight();
  check("line-height + increases spacing (never collapses to 0)", lhVal > 1.8 && lh1 > lh0 + 1, `${lh0}px val=${lhVal} -> ${lh1}px`);
  await page.evaluate(() => document.querySelector('[data-step="line"][data-dir="-1"]').click());
  await sleep(250);
  const lh2 = await pLineHeight();
  check("line-height − decreases spacing", lh2 < lh1 - 0.5, `${lh1}px -> ${lh2}px`);
  // EPUB tap step: a visible settings stepper controls how far a side tap
  // scrolls (default 50% of the viewport), instead of a full-page turn.
  const stepVal0 = await page.$eval("#epubStepVal", (e) => parseInt(e.textContent, 10));
  await page.evaluate(() => document.querySelector('[data-step="epubstep"][data-dir="1"]').click());
  await sleep(200);
  const stepVal1 = await page.$eval("#epubStepVal", (e) => parseInt(e.textContent, 10));
  check("epub tap step setting is visible and adjustable", stepVal1 === stepVal0 + 5, `${stepVal0}% -> ${stepVal1}%`);
  await page.evaluate(() => document.querySelector('[data-step="epubstep"][data-dir="-1"]').click());
  await sleep(200);
  await page.evaluate(() => {
    document.querySelector("#settingsBtn").click();
    const b = document.querySelector("#viewer .epub-container");
    if (b) b.scrollTop = 0;
  });
  await sleep(400);
  const tapTop0 = await page.$eval("#viewer .epub-container", (e) => e.scrollTop);
  const tapH = await page.$eval("#viewer .epub-container", (e) => e.clientHeight);
  await page.touchscreen.tap(40, 400);
  await sleep(900);
  const tapTop1 = await page.$eval("#viewer .epub-container", (e) => e.scrollTop);
  check("epub left tap scrolls by the step (not a full page)", tapTop1 > tapTop0 + 20 && tapTop1 - tapTop0 < tapH * 0.8, `${Math.round(tapTop0)} -> ${Math.round(tapTop1)} of ${tapH}px`);
  await page.evaluate(() => document.querySelector("#backBtn").click());
  await sleep(600);

  check("no uncaught page errors", errors.length === 0, errors.slice(0, 2).join(" | "));
} catch (e) {
  failed++;
  console.error("  ✗ test run crashed:", e.message);
} finally {
  await browser.close();
  server.close();
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
