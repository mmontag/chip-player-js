const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { FORMATS } = require('../src/config/index');
const { SOURCES, songIdFromMd5 } = require('../server/sources');
const { parseMetadata } = require('./metadata-parsers');

const DEFAULT_VALID_EXTENSIONS = new Set(FORMATS.map((f) => f.toLowerCase()));
const IMAGE_EXT_REGEX = /\.(png|jpg|jpeg|gif|webp)$/i;
const FRONT_ART_REGEX = /(front|cover|folder|box)/i;
const TEXT_EXT_REGEX = /\.(txt|text|doc|nfo)$/i;

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function toPosix(relPath) {
  return relPath.split(path.sep).join('/');
}

function resolveOverlayDir(overlayRoot, rootName) {
  return path.join(overlayRoot, `${rootName}-local`);
}

function isRuntimeOverlayFile(filename, validExtensions = DEFAULT_VALID_EXTENSIONS) {
  if (filename.startsWith('.')) return false;
  if (IMAGE_EXT_REGEX.test(filename) || TEXT_EXT_REGEX.test(filename)) return true;
  const ext = path.extname(filename).slice(1).toLowerCase();
  return validExtensions.has(ext);
}

function findDirArt(entries, catalogDirPath) {
  const frontImg = entries.find((e) => e.isFile() && FRONT_ART_REGEX.test(e.name) && IMAGE_EXT_REGEX.test(e.name));
  if (frontImg) {
    return `${catalogDirPath}/${frontImg.name}`;
  }
  const anyImg = entries.find((e) => e.isFile() && IMAGE_EXT_REGEX.test(e.name));
  return anyImg ? `${catalogDirPath}/${anyImg.name}` : null;
}

function findSpecificSidecar(entries, baseName, extensions) {
  const regex = new RegExp(`^${escapeRegExp(baseName)}\\.(${extensions.join('|')})$`, 'i');
  const match = entries.find((e) => e.isFile() && regex.test(e.name));
  return match ? match.name : null;
}

/**
 * Mirrors runtime files (audio, images, text sidecars) from `<rootName>-local/`
 * into `Chip Archive/<rootName>/`, preserving mtimes and pruning stale copies.
 * Never modifies the source overlay directory.
 */
function syncOverlayToCatalog(overlayDir, targetDir, options = {}) {
  const {
    dryrun = false,
    validExtensions = DEFAULT_VALID_EXTENSIONS,
  } = options;

  const stats = { copied: 0, skipped: 0, removed: 0, removedDirs: 0 };
  if (!fs.existsSync(overlayDir)) {
    return stats;
  }

  const expectedFiles = new Set();

  function walkSource(srcDir, relDir) {
    const entries = fs.readdirSync(srcDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const srcPath = path.join(srcDir, entry.name);
      const relPath = relDir ? path.join(relDir, entry.name) : entry.name;

      if (entry.isDirectory()) {
        walkSource(srcPath, relPath);
        continue;
      }
      if (!entry.isFile() || !isRuntimeOverlayFile(entry.name, validExtensions)) {
        continue;
      }

      expectedFiles.add(relPath);
      const dstPath = path.join(targetDir, relPath);
      const srcStat = fs.statSync(srcPath);

      let needsCopy = true;
      if (fs.existsSync(dstPath)) {
        const dstStat = fs.statSync(dstPath);
        if (dstStat.size === srcStat.size && Math.abs(dstStat.mtimeMs - srcStat.mtimeMs) < 1000) {
          needsCopy = false;
        }
      }

      if (needsCopy) {
        if (!dryrun) {
          fs.mkdirSync(path.dirname(dstPath), { recursive: true });
          fs.copyFileSync(srcPath, dstPath);
          fs.utimesSync(dstPath, srcStat.atime, srcStat.mtime);
        }
        stats.copied++;
      } else {
        stats.skipped++;
      }
    }
  }

  function pruneTarget(curDir, relDir) {
    if (!fs.existsSync(curDir)) return false;
    const entries = fs.readdirSync(curDir, { withFileTypes: true });
    let hasRemaining = false;

    for (const entry of entries) {
      const fullPath = path.join(curDir, entry.name);
      const relPath = relDir ? path.join(relDir, entry.name) : entry.name;

      if (entry.isDirectory()) {
        const childHasContent = pruneTarget(fullPath, relPath);
        if (childHasContent) {
          hasRemaining = true;
        } else {
          if (!dryrun) fs.rmdirSync(fullPath);
          stats.removedDirs++;
        }
      } else if (entry.isFile()) {
        if (expectedFiles.has(relPath)) {
          hasRemaining = true;
        } else {
          if (!dryrun) fs.unlinkSync(fullPath);
          stats.removed++;
        }
      }
    }
    return hasRemaining;
  }

  walkSource(overlayDir, '');
  if (fs.existsSync(targetDir)) {
    pruneTarget(targetDir, '');
  }

  return stats;
}

/**
 * Scans an external archive's local overlay directory (e.g. `modland.com-local/`)
 * for playable audio tracks, folder/track images, and text sidecars.
 */
function loadLocalOverlay(rootName, overlayDir, options = {}) {
  const { validExtensions = DEFAULT_VALID_EXTENSIONS } = options;
  if (!fs.existsSync(overlayDir)) {
    return null;
  }

  const t0 = Date.now();
  const tracks = [];
  const dirImages = new Map();
  const dirTexts = new Map();
  let imageCount = 0;
  let textCount = 0;

  function walk(absDir, relDir) {
    const entries = fs.readdirSync(absDir, { withFileTypes: true });
    const posixRelDir = relDir ? toPosix(relDir) : '';
    const catalogDirPath = posixRelDir ? `${rootName}/${posixRelDir}` : rootName;

    const dirArt = findDirArt(entries, catalogDirPath);
    if (dirArt) {
      dirImages.set(catalogDirPath, dirArt);
      imageCount++;
    }

    const textEntries = entries.filter((e) => e.isFile() && !e.name.startsWith('.') && TEXT_EXT_REGEX.test(e.name));
    if (textEntries.length > 0) {
      const contents = textEntries.map((e) => fs.readFileSync(path.join(absDir, e.name), 'utf8'));
      dirTexts.set(catalogDirPath, contents);
      textCount += contents.length;
    }

    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const fullPath = path.join(absDir, entry.name);
      const nextRel = relDir ? path.join(relDir, entry.name) : entry.name;

      if (entry.isDirectory()) {
        walk(fullPath, nextRel);
        continue;
      }
      if (!entry.isFile()) continue;

      const extWithDot = path.extname(entry.name);
      const ext = extWithDot.slice(1).toLowerCase();
      if (!validExtensions.has(ext)) continue;

      const stat = fs.statSync(fullPath);
      const buffer = fs.readFileSync(fullPath);
      const md5 = crypto.createHash('md5').update(buffer).digest('hex');
      const songId = songIdFromMd5(md5);
      const oldSongId = crypto.createHash('sha256').update(buffer).digest().toString('base64url').substring(0, 8);

      const posixRelFile = toPosix(nextRel);
      const catalogPath = `${rootName}/${posixRelFile}`;
      const baseName = path.basename(entry.name, extWithDot);
      const meta = parseMetadata(buffer, ext, catalogPath);

      const specificImgName = findSpecificSidecar(entries, baseName, ['png', 'jpg', 'jpeg', 'gif', 'webp']);
      const specificImagePath = specificImgName ? `${catalogDirPath}/${specificImgName}` : null;
      const specificTxtName = findSpecificSidecar(entries, baseName, ['txt', 'text', 'doc', 'nfo']);
      const specificTextContent = specificTxtName
        ? fs.readFileSync(path.join(absDir, specificTxtName), 'utf8')
        : null;

      tracks.push({
        dirPath: catalogDirPath,
        filename: entry.name,
        path: catalogPath,
        extension: ext,
        songId,
        oldSongId,
        title: meta.title || baseName,
        artist: meta.artist || null,
        contributor: meta.contributor || null,
        game: meta.game || null,
        system: meta.system !== undefined ? meta.system : rootName,
        copyright: meta.copyright || null,
        fileSize: stat.size,
        mtime: stat.mtime.toISOString(),
        md5,
        sourceId: SOURCES.LOCAL,
        externalId: null,
        specificImagePath,
        specificTextContent,
      });
    }
  }

  walk(overlayDir, '');

  return {
    overlayDir,
    tracks,
    dirImages,
    dirTexts,
    stats: {
      trackCount: tracks.length,
      imageCount,
      textCount,
      elapsedMs: Date.now() - t0,
    },
  };
}

module.exports = {
  IMAGE_EXT_REGEX,
  TEXT_EXT_REGEX,
  resolveOverlayDir,
  isRuntimeOverlayFile,
  syncOverlayToCatalog,
  loadLocalOverlay,
};
