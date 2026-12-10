#!/usr/bin/env node

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { Command } = require('commander');
const chalk = require('chalk');
const { FORMATS } = require('../src/config/index');
const { SOURCES, ensureSourceSchema, songIdFromMd5 } = require('../server/sources');
const {
  DEFAULT_MODLAND_TAR_PATH,
  ensureModlandMtimeColumn,
  hydrateModlandMtimes,
} = require('./modland-mtime');
const {
  resolveOverlayDir,
  syncOverlayToCatalog,
  loadLocalOverlay,
} = require('./external-overlay');

const CATALOG_DIR = path.resolve(__dirname, '../catalog');
const DEFAULT_OVERLAY_ROOT = fs.existsSync(CATALOG_DIR)
  ? path.dirname(fs.realpathSync(CATALOG_DIR))
  : path.resolve(__dirname, '..');
const CATALOG_DB_PATH = path.resolve(__dirname, '../server/catalog.db');
const MODARCHIVE_DB_PATH = path.resolve(__dirname, '../server/modarchive.db');
const MODLAND_DB_PATH = path.resolve(__dirname, '../server/modland.db');

const VALID_EXTENSIONS = new Set(FORMATS.map((f) => f.toLowerCase()));
const NUMERIC_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

const MODARCHIVE_ROOT = 'modarchive.org';
const MODLAND_ROOT = 'modland.com';

const ENABLED_SOURCES = new Set(['modarchive', 'modland']);
const SOURCE_META = {
  modarchive: { sourceId: SOURCES.MODARCHIVE, rootName: MODARCHIVE_ROOT },
  modland: { sourceId: SOURCES.MODLAND, rootName: MODLAND_ROOT },
};

// Modland .mus files are C64 Sidplayer / MSX FAC SoundTracker / X68000 MDX (not Doom MUS),
// and Modland .sid files are Amiga SidMon 1 (not C64 PSID/RSID).
const MODLAND_EXCLUDED_EXTENSIONS = new Set(['mus', 'sid']);
const MODLAND_EXCLUDED_FORMATS = new Set([
  // Existing exclusions
  'Video Game Music',
  'Ad Lib',

  // Unsupported alternative .mod formats
  'Audio Sculpture',
  'Chiptracker',
  'Digital Tracker MOD',
  "His Master's Noise",
  'Octalyser',
  'Pollytracker',
  'Soundtracker',
  'Soundtracker 2.6',
  'Startrekker AM',
  'Startrekker FLT8',

  // Duplicated console / synth archives already covered by local catalog
  'Gameboy Sound Format',
  'Gameboy Sound System',
  'Nintendo Sound Format',
  'Nintendo SPC',
  'Ultra64 Sound Format',
  'V2',
]);

const MODARCHIVE_SYSTEM_BY_FORMAT = {
  MOD: 'Amiga',
  XM: 'PC',
  IT: 'PC',
  S3M: 'PC',
};

function parseCliArgs(argv) {
  const program = new Command();

  program
    .name('import-external')
    .description('Ingest mirrored external archives (ModArchive, Modland) into server/catalog.db.')
    .requiredOption('-s, --source <source>', 'Source to import: modarchive, modland, or all')
    .option('-l, --limit <number>', 'Max tracks to import per source (0 = unlimited)', '0')
    .option('-d, --dryrun', 'Compute stats without modifying catalog.db or modland.db', false)
    .option('-v, --verbose', 'Verbose output', false)
    .option('--prune-raw-meta', 'Clear unused raw_meta column across catalog.db during import', false)
    .option('--vacuum', 'Run VACUUM after import to reclaim disk space', false)
    .option('--remove', 'Remove the specified source from catalog.db instead of importing', false)
    .option('--allow-disabled', 'Allow importing a currently disabled source', false)
    .option('--overlay-root <path>', 'Parent directory containing <rootName>-local overlay folders', DEFAULT_OVERLAY_ROOT)
    .option('--modland-tar <path>', 'Path to 2014 Modland tar listing for offline mtime backfill', DEFAULT_MODLAND_TAR_PATH)
    .option('--scrape-mtimes', 'Opt-in: scrape modland.com HTML listings for tracks still missing mtime', false)
    .option('--scrape-concurrency <number>', 'Concurrent HTTP requests when scraping modland.com mtimes', '3')
    .option('--scrape-delay <ms>', 'Delay in ms between requests per worker when scraping mtimes', '500')
    .option('--scrape-limit <number>', 'Max directories to scrape per run (0 = unlimited)', '0')
    .parse(argv);

  const options = program.opts();
  const sourceArg = options.source.toLowerCase();
  if (!['modarchive', 'modland', 'all'].includes(sourceArg)) {
    console.error(chalk.red(`Invalid --source "${options.source}". Expected: modarchive, modland, or all.`));
    process.exit(1);
  }

  const parsedDelay = parseInt(options.scrapeDelay, 10);
  return {
    ...options,
    sourceArg,
    limit: parseInt(options.limit, 10) || 0,
    scrapeConcurrency: Math.max(1, parseInt(options.scrapeConcurrency, 10) || 3),
    scrapeDelayMs: Number.isNaN(parsedDelay) ? 500 : Math.max(0, parsedDelay),
    scrapeLimit: Math.max(0, parseInt(options.scrapeLimit, 10) || 0),
  };
}

function sanitizeSegment(raw) {
  if (!raw) return null;
  const cleaned = String(raw)
    .replace(/[/\\]/g, '\u00b7')
    .replace(/[\x00-\x1f]/g, '')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return null;
  return cleaned;
}

function getUnknownBucket(filename) {
  const first = (filename || '').charAt(0).toUpperCase();
  if (first >= 'A' && first <= 'Z') return first;
  if (first >= '0' && first <= '9') return '0-9';
  return '_';
}

function disambiguateFilename(filename, id) {
  const ext = path.posix.extname(filename);
  const base = ext ? filename.slice(0, -ext.length) : filename;
  return `${base} (${id})${ext}`;
}

function formatBytes(bytes) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function loadModArchiveTracks(maxCount) {
  if (!fs.existsSync(MODARCHIVE_DB_PATH)) {
    throw new Error(`ModArchive mirror not found at ${MODARCHIVE_DB_PATH}`);
  }

  const maDb = new Database(MODARCHIVE_DB_PATH, { readonly: true });
  const t0 = Date.now();

  // Canonicalize artist folder casing: prefer linked artist casing, then most-frequent guessed casing.
  const canonicalArtistByLower = new Map();
  for (const row of maDb.prepare(`
    SELECT alias FROM artists WHERE alias IS NOT NULL AND TRIM(alias) != '' ORDER BY id ASC
  `).iterate()) {
    const clean = sanitizeSegment(row.alias);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (!canonicalArtistByLower.has(key)) {
      canonicalArtistByLower.set(key, clean);
    }
  }
  for (const row of maDb.prepare(`
    SELECT alias, COUNT(*) AS c
    FROM module_guessed_artists
    WHERE alias IS NOT NULL AND TRIM(alias) != ''
    GROUP BY alias
    ORDER BY c DESC, alias ASC
  `).iterate()) {
    const clean = sanitizeSegment(row.alias);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (!canonicalArtistByLower.has(key)) {
      canonicalArtistByLower.set(key, clean);
    }
  }

  const linkedArtists = new Map();
  for (const row of maDb.prepare(`
    SELECT ma.module_id, a.alias
    FROM module_artists ma
    JOIN artists a ON a.id = ma.artist_id
    WHERE a.alias IS NOT NULL AND TRIM(a.alias) != ''
    ORDER BY ma.module_id, a.id ASC
  `).iterate()) {
    let list = linkedArtists.get(row.module_id);
    if (!list) {
      list = [];
      linkedArtists.set(row.module_id, list);
    }
    list.push(row.alias.trim());
  }

  const guessedArtists = new Map();
  for (const row of maDb.prepare(`
    SELECT module_id, alias
    FROM module_guessed_artists
    WHERE alias IS NOT NULL AND TRIM(alias) != ''
    ORDER BY module_id, LOWER(alias) ASC
  `).iterate()) {
    let list = guessedArtists.get(row.module_id);
    if (!list) {
      list = [];
      guessedArtists.set(row.module_id, list);
    }
    list.push(row.alias.trim());
  }

  const playableFormats = ['MOD', 'XM', 'IT', 'S3M'].filter((f) => VALID_EXTENSIONS.has(f.toLowerCase()));
  const placeholders = playableFormats.map(() => '?').join(',');
  const limitSql = maxCount > 0 ? ` LIMIT ${maxCount}` : '';

  const modules = maDb.prepare(`
    SELECT id, filename, format, upload_timestamp, md5, bytes, songtitle
    FROM modules
    WHERE format IN (${placeholders})
      AND md5 IS NOT NULL AND LENGTH(md5) = 32
    ORDER BY id ASC${limitSql}
  `).all(...playableFormats);

  maDb.close();

  const tracks = [];
  const usedPaths = new Set();
  let collisions = 0;
  let linkedCount = 0;
  let guessedCount = 0;
  let unknownCount = 0;
  let skippedBadExt = 0;

  for (const mod of modules) {
    const ext = path.posix.extname(mod.filename).slice(1).toLowerCase();
    if (!VALID_EXTENSIONS.has(ext)) {
      skippedBadExt++;
      continue;
    }

    const linked = linkedArtists.get(mod.id);
    const guessed = guessedArtists.get(mod.id);
    let artistsList = [];
    let primaryArtist = null;

    if (linked && linked.length > 0) {
      artistsList = linked;
      const clean = sanitizeSegment(linked[0]);
      primaryArtist = clean ? (canonicalArtistByLower.get(clean.toLowerCase()) || clean) : null;
      if (primaryArtist) linkedCount++;
    }
    if (!primaryArtist && guessed && guessed.length > 0) {
      artistsList = guessed;
      const clean = sanitizeSegment(guessed[0]);
      primaryArtist = clean ? (canonicalArtistByLower.get(clean.toLowerCase()) || clean) : null;
      if (primaryArtist) guessedCount++;
    }

    let dirPath;
    if (primaryArtist) {
      dirPath = `${MODARCHIVE_ROOT}/${mod.format}/${primaryArtist}`;
    } else {
      unknownCount++;
      dirPath = `${MODARCHIVE_ROOT}/${mod.format}/_unknown/${getUnknownBucket(mod.filename)}`;
    }

    let finalFilename = sanitizeSegment(mod.filename) || `module_${mod.id}.${ext}`;
    let finalPath = `${dirPath}/${finalFilename}`;
    if (usedPaths.has(finalPath)) {
      collisions++;
      finalFilename = disambiguateFilename(finalFilename, mod.id);
      finalPath = `${dirPath}/${finalFilename}`;
    }
    usedPaths.add(finalPath);

    const mtime = mod.upload_timestamp && mod.upload_timestamp > 0
      ? new Date(mod.upload_timestamp * 1000).toISOString()
      : null;

    const cleanTitle = mod.songtitle && mod.songtitle.trim()
      ? mod.songtitle.trim()
      : path.posix.basename(mod.filename, path.posix.extname(mod.filename));

    tracks.push({
      dirPath,
      filename: finalFilename,
      path: finalPath,
      extension: ext,
      songId: songIdFromMd5(mod.md5),
      title: cleanTitle,
      artist: artistsList.length > 0 ? artistsList.join(', ') : null,
      system: MODARCHIVE_SYSTEM_BY_FORMAT[mod.format] || mod.format,
      fileSize: mod.bytes || 0,
      mtime,
      md5: mod.md5.toLowerCase(),
      sourceId: SOURCES.MODARCHIVE,
      externalId: mod.id,
    });
  }

  return {
    sourceId: SOURCES.MODARCHIVE,
    rootName: MODARCHIVE_ROOT,
    tracks,
    stats: {
      elapsedMs: Date.now() - t0,
      linkedCount,
      guessedCount,
      unknownCount,
      collisions,
      skippedBadExt,
    },
  };
}

async function loadModlandTracks(maxCount, opts = {}) {
  if (!fs.existsSync(MODLAND_DB_PATH)) {
    throw new Error(`Modland mirror not found at ${MODLAND_DB_PATH}`);
  }

  const mlDb = new Database(MODLAND_DB_PATH, { readonly: Boolean(opts.dryrun) });
  if (!opts.dryrun) {
    mlDb.pragma('journal_mode = WAL');
    ensureModlandMtimeColumn(mlDb);
  }
  const hasMtimeCol = mlDb.prepare('PRAGMA table_info(modules)').all().some((c) => c.name === 'mtime');
  const t0 = Date.now();

  const artistsByModule = new Map();
  for (const row of mlDb.prepare(`
    SELECT ma.module_id, a.name
    FROM module_artists ma
    JOIN artists a ON a.id = ma.artist_id
    WHERE a.name IS NOT NULL AND TRIM(a.name) != '' AND LOWER(TRIM(a.name)) != '- unknown'
    ORDER BY ma.module_id, CASE ma.role WHEN 'primary' THEN 0 ELSE 1 END, a.name COLLATE NOCASE ASC
  `).iterate()) {
    let list = artistsByModule.get(row.module_id);
    if (!list) {
      list = [];
      artistsByModule.set(row.module_id, list);
    }
    list.push(row.name.trim());
  }

  const formatsList = Array.from(VALID_EXTENSIONS).filter((ext) => !MODLAND_EXCLUDED_EXTENSIONS.has(ext));
  const placeholders = formatsList.map(() => '?').join(',');
  const excludedFormatList = Array.from(MODLAND_EXCLUDED_FORMATS);
  const excludedPlaceholders = excludedFormatList.map(() => '?').join(',');
  const limitSql = maxCount > 0 ? ` LIMIT ${maxCount}` : '';
  const mtimeSelect = hasMtimeCol ? 'm.mtime' : 'NULL AS mtime';

  const rawModules = mlDb.prepare(`
    SELECT m.id, m.path, m.filename, m.extension, m.system, m.bytes, m.md5, ${mtimeSelect}, f.name AS format_name
    FROM modules m
    JOIN formats f ON f.id = m.format_id
    WHERE m.is_companion = 0
      AND m.is_non_audio = 0
      AND LOWER(m.extension) IN (${placeholders})
      AND f.name NOT IN (${excludedPlaceholders})
      AND f.parent_name NOT IN (${excludedPlaceholders})
      AND m.md5 IS NOT NULL AND LENGTH(m.md5) = 32
    ORDER BY m.id ASC${limitSql}
  `).all(...formatsList, ...excludedFormatList, ...excludedFormatList);

  const playableModules = [];
  let skippedBadExt = 0;
  for (const mod of rawModules) {
    const ext = path.posix.extname(mod.filename).slice(1).toLowerCase();
    if (!VALID_EXTENSIONS.has(ext)) {
      skippedBadExt++;
      continue;
    }
    mod.resolvedExt = ext;
    playableModules.push(mod);
  }

  const mtimeStats = await hydrateModlandMtimes(mlDb, playableModules, {
    tarPath: opts.modlandTar,
    scrapeMtimes: opts.scrapeMtimes,
    scrapeConcurrency: opts.scrapeConcurrency,
    scrapeDelayMs: opts.scrapeDelayMs,
    scrapeLimit: opts.scrapeLimit,
    dryrun: opts.dryrun,
    verbose: opts.verbose,
  });

  if (!opts.dryrun) {
    mlDb.pragma('wal_checkpoint(TRUNCATE)');
  }
  mlDb.close();

  const tracks = [];
  for (const mod of playableModules) {
    const fullPath = `${MODLAND_ROOT}/${mod.path}`;
    const dirPath = path.posix.dirname(fullPath);
    const artistsList = artistsByModule.get(mod.id) || [];
    const title = path.posix.basename(mod.filename, path.posix.extname(mod.filename));

    tracks.push({
      dirPath,
      filename: mod.filename,
      path: fullPath,
      extension: mod.resolvedExt,
      songId: songIdFromMd5(mod.md5),
      title,
      artist: artistsList.length > 0 ? artistsList.join(', ') : null,
      system: mod.system || mod.format_name || MODLAND_ROOT,
      fileSize: mod.bytes || 0,
      mtime: mod.mtime || null,
      md5: mod.md5.toLowerCase(),
      sourceId: SOURCES.MODLAND,
      externalId: mod.id,
    });
  }

  return {
    sourceId: SOURCES.MODLAND,
    rootName: MODLAND_ROOT,
    tracks,
    stats: {
      elapsedMs: Date.now() - t0,
      skippedBadExt,
      mtimeStats,
    },
  };
}

function mergeRemoteAndOverlayTracks(remoteTracks, overlay) {
  if (!overlay || overlay.tracks.length === 0) {
    return { tracks: remoteTracks, replacedCount: 0 };
  }
  const overlayPaths = new Set(overlay.tracks.map((t) => t.path));
  let replacedCount = 0;
  const filteredRemote = [];
  for (const t of remoteTracks) {
    if (overlayPaths.has(t.path)) {
      replacedCount++;
      continue;
    }
    filteredRemote.push(t);
  }
  return {
    tracks: [...filteredRemote, ...overlay.tracks],
    replacedCount,
  };
}

function buildDirectoryTree(rootName, tracks, overlay = null) {
  const dirs = new Map();

  function ensureDir(dirPath) {
    let node = dirs.get(dirPath);
    if (node) return node;

    const slashIdx = dirPath.lastIndexOf('/');
    const parentPath = slashIdx === -1 ? '' : dirPath.slice(0, slashIdx);
    const name = slashIdx === -1 ? dirPath : dirPath.slice(slashIdx + 1);
    const depth = dirPath.split('/').length;

    node = {
      path: dirPath,
      parentPath,
      name,
      depth,
      count: 0,
      totalSize: 0,
      mtime: null,
      sortOrder: 0,
      imagePath: null,
      textContents: [],
      childDirs: [],
      files: [],
    };
    dirs.set(dirPath, node);

    if (parentPath !== '') {
      const parent = ensureDir(parentPath);
      parent.childDirs.push(node);
    }

    return node;
  }

  ensureDir(rootName);

  for (const track of tracks) {
    const dirNode = ensureDir(track.dirPath);
    dirNode.files.push(track);

    // Propagate recursive stats and latest mtime up to rootName
    let cur = dirNode;
    while (cur) {
      cur.count += 1;
      cur.totalSize += track.fileSize;
      if (track.mtime && (!cur.mtime || track.mtime > cur.mtime)) {
        cur.mtime = track.mtime;
      }
      cur = cur.parentPath ? dirs.get(cur.parentPath) : null;
    }
  }

  // Compute deterministic NUMERIC_COLLATOR sort_order for subdirectories and files
  for (const node of dirs.values()) {
    if (node.childDirs.length > 1) {
      node.childDirs.sort((a, b) => NUMERIC_COLLATOR.compare(a.name, b.name));
    }
    node.childDirs.forEach((child, idx) => {
      child.sortOrder = idx;
    });

    if (node.files.length > 1) {
      node.files.sort((a, b) => NUMERIC_COLLATOR.compare(a.filename, b.filename));
    }
    node.files.forEach((file, idx) => {
      file.sortOrder = idx;
    });
  }

  const sortedDirs = Array.from(dirs.values()).sort((a, b) => {
    if (a.depth !== b.depth) return a.depth - b.depth;
    return NUMERIC_COLLATOR.compare(a.path, b.path);
  });

  // Top-down image & text inheritance across both remote and overlay dirs/tracks
  for (const dir of sortedDirs) {
    const parent = dir.parentPath ? dirs.get(dir.parentPath) : null;
    const ownImage = overlay?.dirImages?.get(dir.path) || null;
    dir.imagePath = ownImage || parent?.imagePath || null;

    const ownTexts = overlay?.dirTexts?.get(dir.path);
    dir.textContents = (ownTexts && ownTexts.length > 0)
      ? ownTexts
      : (parent?.textContents || []);

    for (const file of dir.files) {
      file.imagePath = file.specificImagePath || dir.imagePath || null;
      file.textContents = file.specificTextContent
        ? [file.specificTextContent, ...dir.textContents]
        : dir.textContents;
    }
  }

  return sortedDirs;
}

function createFtsTriggers(db) {
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS music_ai AFTER INSERT ON music BEGIN
      INSERT INTO music_fts(rowid, title, artist, game, system, filename, path)
      VALUES (new.id, new.title, new.artist, new.game, new.system, new.filename, new.path);
    END;

    CREATE TRIGGER IF NOT EXISTS music_ad AFTER DELETE ON music BEGIN
      INSERT INTO music_fts(music_fts, rowid, title, artist, game, system, filename, path)
      VALUES ('delete', old.id, old.title, old.artist, old.game, old.system, old.filename, old.path);
    END;

    CREATE TRIGGER IF NOT EXISTS music_au AFTER UPDATE ON music BEGIN
      INSERT INTO music_fts(music_fts, rowid, title, artist, game, system, filename, path)
      VALUES ('delete', old.id, old.title, old.artist, old.game, old.system, old.filename, old.path);
      INSERT INTO music_fts(rowid, title, artist, game, system, filename, path)
      VALUES (new.id, new.title, new.artist, new.game, new.system, new.filename, new.path);
    END;
  `);
}

function ingestIntoCatalog(db, batches, { pruneRawMeta, verbose }) {
  const rootDir = db.prepare("SELECT id FROM directories WHERE path = ''").get();
  if (!rootDir) {
    throw new Error("Root directory (path = '') not found in catalog.db. Run build-music.js first.");
  }
  const rootId = rootDir.id;

  const deleteMusicBySourceStmt = db.prepare(`
    DELETE FROM music
    WHERE source_id = ?
       OR (source_id = 0 AND path >= ? AND path < ?)
  `);
  const deleteDirsByPrefixStmt = db.prepare('DELETE FROM directories WHERE path = ? OR (path >= ? AND path < ?)');
  const findImageStmt = db.prepare('SELECT id FROM images WHERE path = ?');
  const insertImageStmt = db.prepare('INSERT INTO images (path) VALUES (?)');
  const findTextStmt = db.prepare('SELECT id FROM texts WHERE hash = ?');
  const insertTextStmt = db.prepare('INSERT INTO texts (hash, content) VALUES (?, ?)');
  const insertDirStmt = db.prepare(`
    INSERT INTO directories (parent_id, name, path, image_id, text_ids, sort_order, count, total_size, mtime)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertMusicStmt = db.prepare(`
    INSERT INTO music (
      directory_id, filename, path, extension, song_id, old_song_id, title, artist, contributor, game, system,
      copyright, file_size, mtime, raw_meta, image_id, text_ids, soundfont, md5, sort_order, source_id, external_id
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, ?, ?, ?, ?)
  `);
  const getTopDirsStmt = db.prepare('SELECT id, name FROM directories WHERE parent_id = ?');
  const updateDirSortOrderStmt = db.prepare('UPDATE directories SET sort_order = ? WHERE id = ?');
  const getRootStatsStmt = db.prepare(`
    SELECT
      (SELECT COALESCE(SUM(count), 0) FROM directories WHERE parent_id = ?) +
      (SELECT COUNT(*) FROM music WHERE directory_id = ?) AS count,
      (SELECT COALESCE(SUM(total_size), 0) FROM directories WHERE parent_id = ?) +
      (SELECT COALESCE(SUM(file_size), 0) FROM music WHERE directory_id = ?) AS total_size
  `);
  const updateDirStatsStmt = db.prepare('UPDATE directories SET count = ?, total_size = ? WHERE id = ?');

  const imageIdCache = new Map();
  const textIdCache = new Map();

  function getImageId(imagePath) {
    if (!imagePath) return null;
    if (imageIdCache.has(imagePath)) return imageIdCache.get(imagePath);
    const existing = findImageStmt.get(imagePath);
    const id = existing ? existing.id : insertImageStmt.run(imagePath).lastInsertRowid;
    imageIdCache.set(imagePath, id);
    return id;
  }

  function getTextIdsJson(contents) {
    if (!contents || contents.length === 0) return '[]';
    const ids = [];
    for (const content of contents) {
      if (!content) continue;
      const hash = crypto.createHash('sha256').update(content).digest('hex');
      let id = textIdCache.get(hash);
      if (id === undefined) {
        const existing = findTextStmt.get(hash);
        id = existing ? existing.id : insertTextStmt.run(hash, content).lastInsertRowid;
        textIdCache.set(hash, id);
      }
      ids.push(id);
    }
    return JSON.stringify(ids);
  }

  const tx = db.transaction(() => {
    // Drop FTS triggers during bulk write so FTS5 can be rebuilt once cleanly at the end.
    db.exec(`
      DROP TRIGGER IF EXISTS music_ai;
      DROP TRIGGER IF EXISTS music_ad;
      DROP TRIGGER IF EXISTS music_au;
    `);

    if (pruneRawMeta) {
      const tPrune = Date.now();
      const info = db.prepare('UPDATE music SET raw_meta = NULL WHERE raw_meta IS NOT NULL').run();
      console.log(chalk.cyan(`• Cleared raw_meta on ${info.changes.toLocaleString()} rows in ${((Date.now() - tPrune) / 1000).toFixed(2)}s`));
    }

    for (const batch of batches) {
      const tBatch = Date.now();
      const { sourceId, rootName, tracks, dirs } = batch;

      const deletedTracks = deleteMusicBySourceStmt.run(sourceId, `${rootName}/`, `${rootName}0`).changes;
      const deletedDirs = deleteDirsByPrefixStmt.run(rootName, `${rootName}/`, `${rootName}0`).changes;
      if (tracks.length === 0 && dirs.length === 0) {
        console.log(chalk.green(
          `✔ Removed ${deletedTracks.toLocaleString()} tracks and ${deletedDirs.toLocaleString()} directories for ${rootName} in ${((Date.now() - tBatch) / 1000).toFixed(2)}s`
        ));
        continue;
      }

      if (verbose && (deletedTracks > 0 || deletedDirs > 0)) {
        console.log(chalk.yellow(`• Replaced ${deletedTracks.toLocaleString()} existing tracks and ${deletedDirs.toLocaleString()} dirs under ${rootName}`));
      }

      const dirIdMap = new Map([['', rootId]]);
      for (const dir of dirs) {
        const parentId = dirIdMap.get(dir.parentPath);
        const info = insertDirStmt.run(
          parentId,
          dir.name,
          dir.path,
          getImageId(dir.imagePath),
          getTextIdsJson(dir.textContents),
          dir.sortOrder,
          dir.count,
          dir.totalSize,
          dir.mtime
        );
        dirIdMap.set(dir.path, info.lastInsertRowid);
      }

      for (const track of tracks) {
        const directoryId = dirIdMap.get(track.dirPath);
        insertMusicStmt.run(
          directoryId,
          track.filename,
          track.path,
          track.extension,
          track.songId,
          track.oldSongId || null,
          track.title,
          track.artist,
          track.contributor || null,
          track.game || null,
          track.system,
          track.copyright || null,
          track.fileSize,
          track.mtime,
          getImageId(track.imagePath),
          getTextIdsJson(track.textContents),
          track.md5,
          track.sortOrder,
          track.sourceId,
          track.externalId
        );
      }

      console.log(chalk.green(
        `✔ Inserted ${tracks.length.toLocaleString()} tracks across ${dirs.length.toLocaleString()} directories for ${rootName} in ${((Date.now() - tBatch) / 1000).toFixed(2)}s`
      ));
    }

    // Recompute root directory stats and alphabetical sort_order across local + external top-level dirs.
    const rootStats = getRootStatsStmt.get(rootId, rootId, rootId, rootId);
    updateDirStatsStmt.run(rootStats.count, rootStats.total_size, rootId);

    const topDirs = getTopDirsStmt.all(rootId);
    topDirs.sort((a, b) => NUMERIC_COLLATOR.compare(a.name, b.name));
    topDirs.forEach((d, idx) => updateDirSortOrderStmt.run(idx, d.id));

    // Recreate FTS triggers and rebuild FTS5 index cleanly in one pass.
    createFtsTriggers(db);
    const tFts = Date.now();
    console.log(chalk.cyan('• Rebuilding music_fts index...'));
    db.exec("INSERT INTO music_fts(music_fts) VALUES('rebuild')");
    console.log(chalk.green(`✔ Rebuilt music_fts in ${((Date.now() - tFts) / 1000).toFixed(2)}s`));
  });

  tx();
}

async function main() {
  const options = parseCliArgs(process.argv);
  const { sourceArg, limit } = options;
  const totalStart = Date.now();
  const sourcesToRun = sourceArg === 'all'
    ? (options.remove ? Object.keys(SOURCE_META) : Array.from(ENABLED_SOURCES))
    : [sourceArg];
  const batches = [];

  for (const src of sourcesToRun) {
    if (options.remove) {
      const meta = SOURCE_META[src];
      console.log(chalk.yellow(`\n• Removing ${src} (${meta.rootName}) from catalog.db...`));
      batches.push({ ...meta, tracks: [], dirs: [] });
      continue;
    }

    if (!ENABLED_SOURCES.has(src) && !options.allowDisabled) {
      console.log(chalk.yellow(
        `\n• Source "${src}" is currently disabled. Pass --allow-disabled to import anyway, or --remove to scrub it from catalog.db.`
      ));
      continue;
    }

    console.log(chalk.cyan(`\n• Loading ${src} mirror...`));
    const loaded = src === 'modarchive'
      ? loadModArchiveTracks(limit)
      : await loadModlandTracks(limit, options);

    if (src === 'modland' && loaded.stats.mtimeStats.interrupted) {
      console.log(chalk.yellow('\nScrape interrupted; scraped mtimes were saved to modland.db. Skipping catalog.db write.'));
      return;
    }

    const overlayDir = resolveOverlayDir(options.overlayRoot, loaded.rootName);
    const overlay = loadLocalOverlay(loaded.rootName, overlayDir, { validExtensions: VALID_EXTENSIONS });
    let overlaySyncStats = null;
    if (overlay) {
      const catalogTargetDir = path.join(CATALOG_DIR, loaded.rootName);
      overlaySyncStats = syncOverlayToCatalog(overlayDir, catalogTargetDir, {
        dryrun: options.dryrun,
        validExtensions: VALID_EXTENSIONS,
      });
    }

    const { tracks: mergedTracks, replacedCount } = mergeRemoteAndOverlayTracks(loaded.tracks, overlay);
    const dirs = buildDirectoryTree(loaded.rootName, mergedTracks, overlay);
    const totalBytes = mergedTracks.reduce((sum, t) => sum + t.fileSize, 0);

    console.log(chalk.white(`  Root folder:  ${loaded.rootName}`));
    console.log(chalk.white(`  Tracks:       ${mergedTracks.length.toLocaleString()} (${formatBytes(totalBytes)})`));
    console.log(chalk.white(`  Directories:  ${dirs.length.toLocaleString()}`));
    if (overlay) {
      console.log(chalk.gray(
        `  Overlay:      ${overlayDir} [tracks=${overlay.stats.trackCount.toLocaleString()}, ` +
        `overrode=${replacedCount}, images=${overlay.stats.imageCount}, texts=${overlay.stats.textCount}, ` +
        `sync: copied=${overlaySyncStats.copied}, skipped=${overlaySyncStats.skipped}, removed=${overlaySyncStats.removed}]`
      ));
    }
    if (src === 'modarchive') {
      const { linkedCount, guessedCount, unknownCount, collisions, skippedBadExt } = loaded.stats;
      console.log(chalk.gray(
        `  Artists:      linked=${linkedCount.toLocaleString()}, guessed=${guessedCount.toLocaleString()}, _unknown=${unknownCount.toLocaleString()}, collisions=${collisions.toLocaleString()}, skippedExt=${skippedBadExt}`
      ));
    } else {
      const ms = loaded.stats.mtimeStats;
      const populated = ms.total - ms.remainingMissing;
      const pct = ms.total > 0 ? ((100 * populated) / ms.total).toFixed(2) : '0.00';
      console.log(chalk.gray(
        `  mtimes:       ${populated.toLocaleString()}/${ms.total.toLocaleString()} (${pct}%) ` +
        `[cached=${ms.cachedCount.toLocaleString()}, tarExact=${ms.tarExactCount.toLocaleString()}, ` +
        `tarMoved=${ms.tarMovedCount.toLocaleString()}, scraped=${ms.scrapedTracks.toLocaleString()}, ` +
        `missing=${ms.remainingMissing.toLocaleString()} across ${ms.remainingMissingDirs.toLocaleString()} dirs]`
      ));
      console.log(chalk.gray(`  Skipped ext:  ${loaded.stats.skippedBadExt}`));
      if (ms.remainingMissing > 0 && !options.scrapeMtimes) {
        console.log(chalk.gray(
          `  Tip:          run with --scrape-mtimes to fetch remaining ${ms.remainingMissingDirs.toLocaleString()} dirs from modland.com`
        ));
      }
    }

    batches.push({ ...loaded, tracks: mergedTracks, dirs });
  }

  if (batches.length === 0) {
    return;
  }

  if (options.dryrun) {
    console.log(chalk.yellow('\nDry run mode: catalog.db was not modified.'));
    return;
  }

  const db = new Database(CATALOG_DB_PATH);
  db.pragma('journal_mode = WAL');
  ensureSourceSchema(db);
  db.exec('CREATE INDEX IF NOT EXISTS idx_music_md5 ON music(md5)');

  ingestIntoCatalog(db, batches, {
    pruneRawMeta: options.pruneRawMeta,
    verbose: options.verbose,
  });

  if (options.vacuum) {
    const tVac = Date.now();
    console.log(chalk.cyan('• Running VACUUM...'));
    db.exec('VACUUM');
    console.log(chalk.green(`✔ VACUUM completed in ${((Date.now() - tVac) / 1000).toFixed(2)}s`));
  }

  db.pragma('wal_checkpoint(TRUNCATE)');

  const summary = db.prepare(`
    SELECT s.id, s.name, COUNT(m.id) AS count
    FROM sources s
    LEFT JOIN music m ON m.source_id = s.id
    GROUP BY s.id
    ORDER BY s.id
  `).all();
  const totalDirs = db.prepare('SELECT COUNT(*) AS c FROM directories').get().c;
  const dbSize = fs.statSync(CATALOG_DB_PATH).size;
  db.close();

  console.log(chalk.gray('\n───────────────────────────────────────────────────'));
  console.log(chalk.bold('Catalog Summary'));
  console.log(chalk.gray('───────────────────────────────────────────────────'));
  let grandTotal = 0;
  for (const row of summary) {
    grandTotal += row.count;
    console.log(`  [${row.id}] ${row.name.padEnd(16)} ${row.count.toLocaleString()}`);
  }
  console.log(`  Total tracks:        ${grandTotal.toLocaleString()}`);
  console.log(`  Total directories:   ${totalDirs.toLocaleString()}`);
  console.log(`  catalog.db size:     ${formatBytes(dbSize)}`);
  console.log(`  Total elapsed:       ${((Date.now() - totalStart) / 1000).toFixed(2)}s`);
  console.log(chalk.gray('───────────────────────────────────────────────────'));
}

if (require.main === module) {
  main().catch((err) => {
    console.error(chalk.red(err.stack || err.message));
    process.exit(1);
  });
}

module.exports = {
  MODLAND_EXCLUDED_EXTENSIONS,
  MODLAND_EXCLUDED_FORMATS,
  mergeRemoteAndOverlayTracks,
  buildDirectoryTree,
  ingestIntoCatalog,
};
