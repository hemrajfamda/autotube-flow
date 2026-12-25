import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const ZIP_SIGNATURES = [
  Buffer.from([0x50, 0x4b, 0x03, 0x04]), // Local file header
  Buffer.from([0x50, 0x4b, 0x05, 0x06]), // Empty archive
  Buffer.from([0x50, 0x4b, 0x07, 0x08])  // Spanned archive
];

const DEFAULT_MAX_ENTRIES = 500;
const DEFAULT_MAX_TOTAL_BYTES = 100 * 1024 * 1024; // 100 MB
const DEFAULT_MAX_FILE_BYTES = 25 * 1024 * 1024;   // 25 MB

const NATURAL_COLLATOR = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base"
});

const EXTRACT_PY = `
import json
import os
import stat
import sys
import zipfile
from pathlib import Path

zip_path = sys.argv[1]
dest_dir = Path(sys.argv[2]).resolve()
max_entries = int(sys.argv[3])
max_total_bytes = int(sys.argv[4])
max_file_bytes = int(sys.argv[5])

dest_dir.mkdir(parents=True, exist_ok=True)

def should_skip(parts):
    if not parts:
        return True
    for part in parts:
        if not part or part in (".", ".."):
            return True
        if part == "__MACOSX" or part == ".DS_Store" or part.startswith("._"):
            return True
        if part.startswith("."):
            return True
    return False

extracted = []
total_bytes = 0

with zipfile.ZipFile(zip_path, "r") as zf:
    infos = zf.infolist()
    if len(infos) > max_entries:
        raise ValueError(f"ZIP contains too many entries ({len(infos)} > {max_entries})")

    for info in infos:
        raw_name = info.filename.replace("\\\\", "/")
        if raw_name.startswith("/") or (len(raw_name) >= 2 and raw_name[1] == ":"):
            raise ValueError(f"Unsafe absolute path in ZIP: {info.filename}")

        parts = [p for p in raw_name.split("/") if p]
        if any(p == ".." for p in parts):
            raise ValueError(f"Unsafe path traversal in ZIP: {info.filename}")

        if info.is_dir():
            continue

        if should_skip(parts):
            continue

        mode = info.external_attr >> 16
        if stat.S_ISLNK(mode):
            continue

        if info.file_size > max_file_bytes:
            raise ValueError(f"ZIP entry exceeds size limit: {info.filename} ({info.file_size} bytes)")

        total_bytes += info.file_size
        if total_bytes > max_total_bytes:
            raise ValueError(f"ZIP uncompressed content exceeds limit ({max_total_bytes} bytes)")

        rel_path = Path(*parts)
        target = (dest_dir / rel_path).resolve()
        if target != dest_dir and dest_dir not in target.parents:
            raise ValueError(f"ZIP entry escapes target directory: {info.filename}")

        target.parent.mkdir(parents=True, exist_ok=True)

        written = 0
        with zf.open(info, "r") as src, open(target, "wb") as dst:
            while True:
                chunk = src.read(65536)
                if not chunk:
                    break
                written += len(chunk)
                if written > max_file_bytes:
                    raise ValueError(f"ZIP entry expanded past limit: {info.filename}")
                dst.write(chunk)

        extracted.append(rel_path.as_posix())

print(json.dumps({"files": extracted}))
`;

/**
 * Checks if a file is a ZIP archive using magic bytes and/or filename.
 */
export function isZipFile(filePath, fileName = "") {
  const byName = /\.zip$/i.test(String(fileName || ""));
  if (filePath && fs.existsSync(filePath)) {
    const stat = fs.statSync(filePath);
    if (stat.isFile() && stat.size >= 4) {
      const fd = fs.openSync(filePath, "r");
      try {
        const header = Buffer.alloc(4);
        fs.readSync(fd, header, 0, 4, 0);
        if (ZIP_SIGNATURES.some(sig => header.equals(sig))) {
          return true;
        }
      } finally {
        fs.closeSync(fd);
      }
    }
  }
  return byName;
}

/**
 * Safely extracts a ZIP archive using Python's stdlib zipfile module.
 * Blocks path traversal, symlinks, hidden/macOS metadata files, and zip bombs.
 */
export function extractZipSafely(zipPath, destDir, options = {}) {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;

  if (!fs.existsSync(zipPath)) {
    throw new Error(`ZIP file not found: ${zipPath}`);
  }

  fs.rmSync(destDir, { recursive: true, force: true });
  fs.mkdirSync(destDir, { recursive: true });

  const stdout = execFileSync(
    "python3",
    [
      "-c",
      EXTRACT_PY,
      path.resolve(zipPath),
      path.resolve(destDir),
      String(maxEntries),
      String(maxTotalBytes),
      String(maxFileBytes)
    ],
    { encoding: "utf8", maxBuffer: 10 * 1024 * 1024 }
  );

  const parsed = JSON.parse(stdout.trim() || '{"files":[]}');
  return parsed.files || [];
}

/**
 * Safely resolves a relative zip entry inside an extracted directory.
 */
export function resolveEntryPath(extractedDir, zipEntry) {
  const normalized = String(zipEntry || "")
    .replace(/\\/g, "/")
    .replace(/^\/+/, "");

  if (!normalized || normalized.includes("..")) {
    throw new Error(`Invalid ZIP entry path: ${zipEntry}`);
  }

  const root = path.resolve(extractedDir);
  const full = path.resolve(root, normalized);

  if (full !== root && !full.startsWith(root + path.sep)) {
    throw new Error(`ZIP entry escapes extraction root: ${zipEntry}`);
  }

  return full;
}

function walkFiles(baseDir, currentDir = baseDir, out = []) {
  for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name === "__MACOSX") continue;
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(baseDir, fullPath, out);
    } else if (entry.isFile()) {
      const rel = path.relative(baseDir, fullPath).split(path.sep).join("/");
      out.push(rel);
    }
  }
  return out;
}

function getMetaTag(html, name) {
  const tags = html.match(/<meta\b[^>]*>/gi) || [];
  const target = name.toLowerCase();

  for (const tag of tags) {
    const nameMatch = tag.match(/\bname\s*=\s*["']([^"']+)["']/i);
    const propMatch = tag.match(/\bproperty\s*=\s*["']([^"']+)["']/i);
    const key = (nameMatch?.[1] || propMatch?.[1] || "").toLowerCase();

    if (key === target) {
      const content = tag.match(/\bcontent\s*=\s*["']([^"']*)["']/i);
      return content ? content[1].trim() : "";
    }
  }
  return "";
}

function getSeoJson(html) {
  const match = html.match(
    /<script\b(?=[^>]*\bid\s*=\s*["']youtube-seo-metadata["'])[^>]*>([\s\S]*?)<\/script>/i
  );
  if (!match) return {};
  try {
    const parsed = JSON.parse(match[1].trim());
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function clampDuration(value, fallback = 60) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.max(1, Math.min(300, Math.round(num)));
}

/**
 * Extracts title, description, hashtags, duration, and optional scheduled_at from HTML.
 */
export function extractHtmlMetadata(html, fallbackName = "AutoTube Video") {
  const text = String(html || "");
  const seo = getSeoJson(text);
  const titleMatch = text.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.trim() || "";
  const baseName = path
    .basename(String(fallbackName || "video.html"), path.extname(String(fallbackName || "video.html")))
    .replace(/[-_]+/g, " ")
    .trim();

  const title = (
    seo.title ||
    getMetaTag(text, "youtube-title") ||
    getMetaTag(text, "title") ||
    titleMatch ||
    baseName ||
    "AutoTube Video"
  ).trim();

  const description = (
    seo.description ||
    getMetaTag(text, "youtube-description") ||
    getMetaTag(text, "description") ||
    ""
  ).trim();

  const hashtags = (
    seo.hashtags ||
    getMetaTag(text, "youtube-hashtags") ||
    ""
  );

  const tags = Array.isArray(seo.tags) ? seo.tags : [];

  const rawDuration =
    seo.duration ??
    seo.duration_seconds ??
    getMetaTag(text, "video-duration") ??
    getMetaTag(text, "autotube-duration");

  const duration = rawDuration !== undefined && rawDuration !== ""
    ? clampDuration(rawDuration, 60)
    : null;

  const scheduledAtRaw =
    seo.scheduled_at ||
    seo.scheduledAt ||
    seo.schedule ||
    getMetaTag(text, "scheduled-at") ||
    getMetaTag(text, "autotube-schedule") ||
    "";

  return {
    title,
    description,
    hashtags: Array.isArray(hashtags) ? hashtags.join(" ") : String(hashtags || "").trim(),
    tags,
    duration,
    scheduled_at_raw: String(scheduledAtRaw || "").trim()
  };
}

/**
 * Reads optional manifest.json from the extracted directory root (or single wrapper folder).
 */
export function readManifest(extractedDir) {
  const allFiles = walkFiles(extractedDir);
  const rootManifest = allFiles.find(f => f.toLowerCase() === "manifest.json");
  const nestedManifest =
    rootManifest ||
    allFiles.find(f => /^[^/]+\/manifest\.json$/i.test(f));

  if (!nestedManifest) return null;

  const fullPath = resolveEntryPath(extractedDir, nestedManifest);
  const manifestDir = path.posix.dirname(nestedManifest);

  try {
    const raw = JSON.parse(fs.readFileSync(fullPath, "utf8"));
    if (!raw || typeof raw !== "object") return null;
    return {
      data: raw,
      baseDir: manifestDir === "." ? "" : manifestDir
    };
  } catch (error) {
    console.warn("Could not parse manifest.json:", error.message);
    return null;
  }
}

function normalizeManifestEntryPath(fileField, baseDir) {
  const cleaned = String(fileField || "").replace(/\\/g, "/").replace(/^\/+/, "");
  if (!cleaned) return "";
  return baseDir ? `${baseDir}/${cleaned}` : cleaned;
}

/**
 * Discovers HTML video entries in an extracted ZIP directory.
 * Honors optional manifest.json ordering & metadata overrides.
 */
export function discoverHtmlEntries(extractedDir) {
  const allFiles = walkFiles(extractedDir);
  const htmlFiles = allFiles
    .filter(rel => /\.(html|htm)$/i.test(rel))
    .sort((a, b) => NATURAL_COLLATOR.compare(a, b));

  const htmlSet = new Map(htmlFiles.map(f => [f.toLowerCase(), f]));
  const manifest = readManifest(extractedDir);
  const entries = [];

  if (manifest && Array.isArray(manifest.data.videos) && manifest.data.videos.length > 0) {
    const defaultDuration = manifest.data.duration ?? manifest.data.default_duration ?? null;

    for (const item of manifest.data.videos) {
      if (!item || typeof item !== "object") continue;
      const candidate = normalizeManifestEntryPath(item.file || item.entry || item.html, manifest.baseDir);
      const matched = htmlSet.get(candidate.toLowerCase()) || htmlSet.get(String(item.file || "").toLowerCase());
      if (!matched) {
        console.warn(`Manifest entry not found in ZIP: ${candidate}`);
        continue;
      }

      const fullPath = resolveEntryPath(extractedDir, matched);
      const html = fs.readFileSync(fullPath, "utf8");
      const meta = extractHtmlMetadata(html, path.posix.basename(matched));

      entries.push({
        zip_entry: matched,
        file_name: path.posix.basename(matched),
        full_path: fullPath,
        title: String(item.title || meta.title).trim(),
        description: String(item.description || meta.description).trim(),
        hashtags: Array.isArray(item.hashtags)
          ? item.hashtags.join(" ")
          : String(item.hashtags || meta.hashtags).trim(),
        tags: Array.isArray(item.tags) ? item.tags : meta.tags,
        duration: clampDuration(item.duration ?? item.duration_seconds ?? meta.duration ?? defaultDuration ?? 60, 60),
        scheduled_at_raw: String(item.scheduled_at || item.scheduledAt || item.schedule || meta.scheduled_at_raw || "").trim()
      });
    }

    if (entries.length > 0) {
      return { entries, manifest: manifest.data };
    }
  }

  const defaultDuration = manifest?.data?.duration ?? manifest?.data?.default_duration ?? null;

  for (const rel of htmlFiles) {
    const fullPath = resolveEntryPath(extractedDir, rel);
    const html = fs.readFileSync(fullPath, "utf8");
    const meta = extractHtmlMetadata(html, path.posix.basename(rel));

    entries.push({
      zip_entry: rel,
      file_name: path.posix.basename(rel),
      full_path: fullPath,
      title: meta.title,
      description: meta.description,
      hashtags: meta.hashtags,
      tags: meta.tags,
      duration: clampDuration(meta.duration ?? defaultDuration ?? 60, 60),
      scheduled_at_raw: meta.scheduled_at_raw
    });
  }

  return { entries, manifest: manifest?.data || null };
}
