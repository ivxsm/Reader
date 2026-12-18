/* Tiny static file server for local development and tests.
   No dependencies: serves ./public with the right content types. */
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { networkInterfaces } from "node:os";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../public", import.meta.url));
const DEFAULT_HOST = "127.0.0.1";
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".epub": "application/epub+zip",
  ".pdf": "application/pdf",
  ".webmanifest": "application/manifest+json",
  ".wasm": "application/wasm",
  ".otf": "font/otf",
  ".ttf": "font/ttf",
};

function normalizeHost(value) {
  if (value === "false") return DEFAULT_HOST;
  return !value || value === "true" ? "0.0.0.0" : value;
}

function hostFromArgs(argv, envHost) {
  let host = DEFAULT_HOST, seen = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--host") {
      seen = true;
      const next = argv[i + 1];
      if (next && !next.startsWith("-")) { host = next; i++; }
      else host = "0.0.0.0";
    } else if (arg.startsWith("--host=")) {
      seen = true;
      host = arg.slice("--host=".length);
    }
  }
  // npm maps `npm run dev --host` to npm_config_host instead of argv.
  if (!seen && envHost) host = envHost;
  return normalizeHost(host);
}

function serverUrls(port, host) {
  if (host === "localhost" || host === "127.0.0.1" || host === "::1") {
    return [`http://localhost:${port}`];
  }
  if (host === "0.0.0.0" || host === "::") {
    const urls = [`http://localhost:${port}`];
    for (const addresses of Object.values(networkInterfaces())) {
      for (const info of addresses || []) {
        if (!info.internal && info.family === "IPv4") {
          urls.push(`http://${info.address}:${port}`);
        }
      }
    }
    return urls;
  }
  const display = host.includes(":") ? `[${host}]` : host;
  return [`http://${display}:${port}`];
}

export function serve(port = 0, host = DEFAULT_HOST) {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://localhost");
      let path = normalize(decodeURIComponent(url.pathname));
      if (path.includes("..")) { res.writeHead(403).end(); return; }
      if (path === "/" || path.endsWith("/")) path += "index.html";
      const file = join(ROOT, path);
      const info = await stat(file).catch(() => null);
      if (!info || !info.isFile()) { res.writeHead(404).end("not found"); return; }
      const body = await readFile(file);
      res.writeHead(200, {
        "Content-Type": TYPES[extname(file)] || "application/octet-stream",
        "Cache-Control": "no-store",
      });
      res.end(body);
    } catch (e) {
      res.writeHead(500).end(String(e));
    }
  });
  return new Promise((resolve) => {
    server.listen(port, host, () => resolve({ server, port: server.address().port }));
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const host = hostFromArgs(process.argv.slice(2), process.env.npm_config_host);
  const { port } = await serve(Number(process.env.PORT) || 5173, host);
  console.log(`Reader dev server: ${serverUrls(port, host).join("\n  ")}`);
}
