// api/photos.js - Supports Offline (local ./photos folder) and Online (Google Drive on Vercel)
import fs from "node:fs";
import path from "node:path";

const IMAGE_EXTENSIONS = new Set([
  ".jpg", ".jpeg", ".png", ".webp", ".gif", ".avif", ".bmp", ".svg"
]);

function slugify(name) {
  return (name || "album")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "album";
}

function encodeUrlSegments(relPath) {
  return relPath
    .split(/[\\/]/)
    .filter(Boolean)
    .map(seg => encodeURIComponent(seg))
    .join("/");
}

async function readConfig() {
  const configPath = path.join(process.cwd(), "albums.config.json");
  try {
    const raw = await fs.promises.readFile(configPath, "utf8");
    return JSON.parse(raw);
  } catch {
    return { title: "Family Photo Gallery", mode: "offline", gdrive: { albums: [] } };
  }
}

async function walkPhotosDir(dir, baseDir, results = []) {
  const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkPhotosDir(fullPath, baseDir, results);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (!IMAGE_EXTENSIONS.has(ext)) continue;

      const stat = await fs.promises.stat(fullPath).catch(() => null);
      const rel = path.relative(baseDir, fullPath);
      results.push({ fullPath, rel, name: entry.name, stat });
    }
  }
  return results;
}

async function getOfflineAlbums() {
  const photosDir = path.join(process.cwd(), "photos");
  const exists = await fs.promises.stat(photosDir).then(s => s.isDirectory()).catch(() => false);

  if (exists) {
    const files = await walkPhotosDir(photosDir, photosDir);
    const albumMap = new Map();

    for (const file of files) {
      const parts = file.rel.split(/[\\/]/).filter(Boolean);
      const albumTitle = parts.length > 1 ? parts[0] : "General";

      let albumId = slugify(albumTitle);
      if (albumMap.has(albumId) && albumMap.get(albumId).title !== albumTitle) {
        let suffix = 2;
        while (albumMap.has(`${albumId}-${suffix}`) && albumMap.get(`${albumId}-${suffix}`).title !== albumTitle) {
          suffix += 1;
        }
        albumId = `${albumId}-${suffix}`;
      }

      if (!albumMap.has(albumId)) {
        albumMap.set(albumId, { id: albumId, title: albumTitle, photos: [] });
      }

      const relUrl = `/photos/${encodeUrlSegments(file.rel)}`;
      albumMap.get(albumId).photos.push({
        id: `${albumId}/${file.name}`,
        name: file.name,
        albumId,
        album: albumTitle,
        thumbUrl: relUrl,
        fullUrl: relUrl,
        downloadUrl: relUrl,
        date: file.stat ? file.stat.mtime.toISOString() : "",
        size: file.stat ? file.stat.size : 0
      });
    }

    return Array.from(albumMap.values()).map(a => ({
      id: a.id,
      title: a.title,
      count: a.photos.length,
      photos: a.photos
    }));
  }

  // Fallback to pre-generated photos-manifest.json if ./photos is absent
  const manifestPath = path.join(process.cwd(), "photos-manifest.json");
  try {
    const raw = await fs.promises.readFile(manifestPath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed.albums || [];
  } catch {
    return [];
  }
}

async function fetchGDriveFolderPhotos(folderId, albumId, albumTitle, apiKey) {
  const photos = [];
  let pageToken = "";

  do {
    const q = `'${folderId}' in parents and mimeType contains 'image/' and trashed = false`;
    const params = new URLSearchParams({
      key: apiKey,
      q,
      fields: "nextPageToken,files(id,name,mimeType,createdTime,modifiedTime,size)",
      orderBy: "name",
      pageSize: "1000",
      supportsAllDrives: "true",
      includeItemsFromAllDrives: "true"
    });
    if (pageToken) params.set("pageToken", pageToken);

    const response = await fetch(`https://www.googleapis.com/drive/v3/files?${params.toString()}`);
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Google Drive API error (${response.status}): ${text}`);
    }

    const data = await response.json();
    for (const file of (data.files || [])) {
      photos.push({
        id: file.id,
        name: file.name,
        albumId,
        album: albumTitle,
        thumbUrl: `https://drive.google.com/thumbnail?id=${file.id}&sz=w480`,
        fullUrl: `https://drive.google.com/thumbnail?id=${file.id}&sz=w1920`,
        downloadUrl: `https://drive.google.com/uc?export=download&id=${file.id}`,
        date: file.modifiedTime || file.createdTime || "",
        size: Number(file.size || 0)
      });
    }

    pageToken = data.nextPageToken || "";
  } while (pageToken);

  return photos;
}

function decodeHtmlEntities(str) {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

async function fetchPublicGDriveFolderScrape(folderId, albumId, albumTitle) {
  const res = await fetch(`https://drive.google.com/embeddedfolderview?id=${encodeURIComponent(folderId)}#list`, {
    signal: AbortSignal.timeout(12000),
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
    }
  });
  if (!res.ok) {
    throw new Error(`Could not access Google Drive folder (HTTP ${res.status}). Make sure sharing is 'Anyone with the link'.`);
  }
  const html = await res.text();
  const photos = [];
  const seen = new Set();

  // Extract entries from embeddedfolderview markup
  const entryRegex = /id="entry-([a-zA-Z0-9_-]{15,})"[\s\S]*?<div class="flip-entry-title">([^<]+)<\/div>/g;
  let match;
  while ((match = entryRegex.exec(html)) !== null) {
    const fileId = match[1];
    const name = decodeHtmlEntities(match[2].trim());
    if (seen.has(fileId)) continue;
    // Skip obvious non-image files when an extension is present
    const ext = path.extname(name).toLowerCase();
    if (ext && !IMAGE_EXTENSIONS.has(ext)) continue;
    seen.add(fileId);
    photos.push({
      id: `gdrive:${fileId}`,
      name,
      albumId,
      album: albumTitle,
      isDrive: true,
      thumbUrl: `https://drive.google.com/thumbnail?id=${fileId}&sz=w480`,
      fullUrl: `https://drive.google.com/thumbnail?id=${fileId}&sz=w1920`,
      downloadUrl: `https://drive.google.com/uc?export=download&id=${fileId}`,
      date: "",
      size: 0
    });
  }

  // Fallback regex for file/d/<id> links if flip-entry markup differs
  if (photos.length === 0) {
    const linkRegex = /\/file\/d\/([a-zA-Z0-9_-]{20,})\//g;
    let idx = 1;
    while ((match = linkRegex.exec(html)) !== null) {
      const fileId = match[1];
      if (seen.has(fileId)) continue;
      seen.add(fileId);
      photos.push({
        id: `gdrive:${fileId}`,
        name: `Drive Photo ${idx++}`,
        albumId,
        album: albumTitle,
        isDrive: true,
        thumbUrl: `https://drive.google.com/thumbnail?id=${fileId}&sz=w480`,
        fullUrl: `https://drive.google.com/thumbnail?id=${fileId}&sz=w1920`,
        downloadUrl: `https://drive.google.com/uc?export=download&id=${fileId}`,
        date: "",
        size: 0
      });
    }
  }

  return photos;
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (req.method === "OPTIONS") {
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    return res.status(204).end();
  }

  try {
    let query = req.query;
    if (!query || typeof query !== "object") {
      const parsedUrl = new URL(req.url || "/", "http://localhost");
      query = Object.fromEntries(parsedUrl.searchParams);
    }

    const config = await readConfig();
    const apiKey = process.env.GOOGLE_DRIVE_API_KEY || query.key || "";
    const folderIdParam = query.folderId;

    // Ad-hoc public Google Drive folder lookup (used when user pastes a Drive folder link)
    if (folderIdParam) {
      const cleanId = String(folderIdParam).replace(/[^a-zA-Z0-9_-]/g, "");
      if (!cleanId) return res.status(400).json({ error: "Invalid folderId" });
      const albumTitle = (query.title && String(query.title).trim()) || "Google Drive Folder";
      const albumId = slugify(albumTitle);
      const photos = apiKey
        ? await fetchGDriveFolderPhotos(cleanId, albumId, albumTitle, apiKey)
        : await fetchPublicGDriveFolderScrape(cleanId, albumId, albumTitle);

      res.setHeader("Cache-Control", "s-maxage=900, stale-while-revalidate=3600");
      return res.status(200).json({
        mode: "gdrive",
        folderId: cleanId,
        albumId,
        title: albumTitle,
        count: photos.length,
        photos
      });
    }

    const gdriveAlbums = process.env.GDRIVE_ALBUMS
      ? JSON.parse(process.env.GDRIVE_ALBUMS)
      : (config.gdrive && config.gdrive.albums) || [];

    const validAlbums = gdriveAlbums.filter(
      a => a.folderId && !String(a.folderId).startsWith("YOUR_GOOGLE_DRIVE_FOLDER_ID")
    );

    const mode = process.env.GALLERY_MODE
      || (validAlbums.length > 0 ? "gdrive" : (apiKey ? "gdrive" : config.mode || "offline"));
    const requestedAlbum = query.album || "all";

    if (mode === "gdrive") {
      if (validAlbums.length === 0) {
        return res.status(400).json({
          error: "No Google Drive folder IDs configured in albums.config.json or GDRIVE_ALBUMS."
        });
      }

      const loadFolder = (folderId, id, title) => (
        apiKey
          ? fetchGDriveFolderPhotos(folderId, id, title, apiKey)
          : fetchPublicGDriveFolderScrape(folderId, id, title)
      );

      let photos = [];
      let currentTitle = "All Photos";
      let manifestAlbums = null;

      if (requestedAlbum === "all") {
        const results = await Promise.all(
          validAlbums.map(async (a) => {
            const albumId = a.id || slugify(a.title);
            const albumTitle = a.title || "Drive Album";
            const items = await loadFolder(a.folderId, albumId, albumTitle);
            return { id: albumId, title: albumTitle, count: items.length, photos: items };
          })
        );
        manifestAlbums = results;
        photos = results.flatMap(r => r.photos);
      } else {
        const target = validAlbums.find(a => (a.id || slugify(a.title)) === requestedAlbum);
        if (!target) {
          return res.status(404).json({ error: "Album not found" });
        }
        const albumId = target.id || slugify(target.title);
        currentTitle = target.title || "Drive Album";
        photos = await loadFolder(target.folderId, albumId, currentTitle);
      }

      res.setHeader("Cache-Control", "s-maxage=900, stale-while-revalidate=3600");
      return res.status(200).json({
        mode: "gdrive",
        albums: [
          { id: "all", title: "All Photos" },
          ...validAlbums.map(a => ({ id: a.id || slugify(a.title), title: a.title || "Drive Album" }))
        ],
        manifestAlbums,
        currentId: requestedAlbum,
        current: currentTitle,
        count: photos.length,
        photos
      });
    }

    // Offline / local mode
    const albums = await getOfflineAlbums();
    const totalCount = albums.reduce((sum, a) => sum + a.photos.length, 0);

    return res.status(200).json({
      mode: "offline",
      currentId: requestedAlbum,
      count: totalCount,
      manifestAlbums: albums
    });
  } catch (err) {
    return res.status(500).json({
      error: "Failed to load gallery",
      details: err.message
    });
  }
}
