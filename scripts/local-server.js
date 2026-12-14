// scripts/local-server.js - Local development server (ESM, Node >= 18)
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import photosHandler from "../api/photos.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const PORT = Number(process.env.PORT) || 3000;

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".bin": "application/octet-stream"
};

function resolveSafePath(requestPath) {
  const decoded = decodeURIComponent(requestPath);
  const cleanRel = decoded.replace(/^\/+/, "");
  const resolved = path.resolve(ROOT_DIR, cleanRel);
  const rootWithSep = ROOT_DIR.endsWith(path.sep) ? ROOT_DIR : ROOT_DIR + path.sep;
  if (resolved !== ROOT_DIR && !resolved.startsWith(rootWithSep)) {
    return null;
  }
  return resolved;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", `http://localhost:${PORT}`);

    // API endpoint: /api/photos?album=...
    if (url.pathname === "/api/photos") {
      req.query = Object.fromEntries(url.searchParams);
      res.status = (code) => {
        res.statusCode = code;
        return res;
      };
      res.json = (data) => {
        if (!res.headersSent) {
          res.setHeader("Access-Control-Allow-Origin", "*");
          res.setHeader("Content-Type", "application/json; charset=utf-8");
        }
        res.end(JSON.stringify(data));
      };
      return await photosHandler(req, res);
    }

    // Root -> index.html
    const targetUrlPath = url.pathname === "/" ? "/index.html" : url.pathname;
    const allowedTopFiles = new Set([
      "/index.html",
      "/offline-manifest.js",
      "/photos-manifest.json",
      "/albums.config.json"
    ]);

    const isAllowedFolder = targetUrlPath.startsWith("/photos/")
      || targetUrlPath.startsWith("/vendor/")
      || targetUrlPath.startsWith("/models/");
    if (!allowedTopFiles.has(targetUrlPath) && !isAllowedFolder) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("Not found");
    }

    const filePath = resolveSafePath(targetUrlPath);
    if (!filePath) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("Forbidden");
    }

    const stat = await fs.promises.stat(filePath).catch(() => null);
    if (!stat || !stat.isFile()) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("Not found");
    }

    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
      "Content-Length": stat.size
    });
    fs.createReadStream(filePath).pipe(res);
  } catch (err) {
    if (!res.headersSent) {
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
    }
    res.end("Internal Server Error");
  }
});

server.listen(PORT, () => {
  console.log(`Family Photo Gallery running at http://localhost:${PORT}`);
});
