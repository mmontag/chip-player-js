#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const chalk = require('chalk');
const { Command } = require('commander');
const Database = require('better-sqlite3');
const unzipper = require('unzipper');
const { ensureModlandMtimeColumn } = require('./modland-mtime');

const ROOT_DIR = path.resolve(__dirname, '..');

const COMPANION_EXTS = new Set([
  'gsflib', 'usflib', '2sflib', 'psflib', 'psf2lib',
  'dsflib', 'ssflib', 'qsflib', 'snsflib', 'pdx', 'instr',
]);
const NON_AUDIO_EXTS = new Set([
  'txt', 'm3u', 'nfo', 'diz', 'doc', 'readme', '1st',
]);
const AMIGA_PREFIX_TOKENS = new Set([
  'mdat', 'smpl', 'smp', 'ash', 'jpn', 'jpnd', 'mod', 'fc', 'bss', 'dw', 'cus', 'sng', 'ins', 'tfx', 'rh', 'mug',
]);
const KNOWN_AUDIO_SUFFIXES = new Set([
  'mod', 'xm', 'it', 's3m', 'mptm', 'mo3', 'mtm', 'stm', '669', 'ahx', 'hvl',
  'med', 'mmd0', 'mmd1', 'mmd2', 'mmd3', 'okt', 'ult', 'far', 'ptm', 'dbm',
  'digi', 'amf', 'gdm', 'imf', 'mdl', 'dtm', 'sid', 'rsid', 'spc', 'vgm', 'vgz',
  'mdx', 'nsf', 'nsfe', 'gbs', 'gsf', 'minigsf', 'usf', 'miniusf', '2sf', 'mini2sf',
  'psf', 'minipsf', 'psf2', 'minipsf2', 'dsf', 'minidsf', 'ssf', 'minissf',
  'pt3', 'pt2', 'stc', 'asc', 'sndh', 'ym', 'sc68', 'sap', 's98', 'ay', 'v2m',
]);

const program = new Command();
program
  .name('mirror-modland')
  .description('Mirrors Modland allmods.zip and allmods_md5.zip into a standalone SQLite database.')
  .option('--db <path>', 'Path to SQLite mirror database', path.resolve(__dirname, '../server/modland.db'))
  .option('--mirror <url>', 'Modland HTTP/HTTPS mirror base URL', 'https://modland.com')
  .option('--exclude <prefixes>', 'Comma-separated top-level directories to exclude', 'HVSC')
  .option('--include-hvsc', 'Include HVSC directory (overrides default HVSC exclusion)', false)
  .option('--skip-md5', 'Skip downloading allmods_md5.zip', false)
  .option('--no-prune', 'Do not delete rows missing from the latest allmods.txt')
  .option('--force', 'Re-download and re-index even if ETag/Last-Modified matches', false)
  .option('--limit <n>', 'Max entries to ingest for testing (0 = unlimited)', '0')
  .option('-v, --verbose', 'Verbose logging', false)
  .parse(process.argv);

const options = program.opts();
const mirrorBase = options.mirror.replace(/\/+$/, '');
const limit = Math.max(0, parseInt(options.limit, 10) || 0);
const dbPath = path.resolve(options.db);

const excludedTopDirs = new Set(
  (options.exclude || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
);
if (options.includeHvsc) {
  excludedTopDirs.delete('HVSC');
}

fs.mkdirSync(path.dirname(dbPath), { recursive: true });
const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');

initSchema(db);
const statements = prepareStatements(db);

/**
 * Initialize standalone Modland mirror schema, indexes, and convenience view.
 */
function initSchema(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS formats (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      parent_name TEXT NOT NULL DEFAULT '',
      system TEXT,
      file_count INTEGER DEFAULT 0,
      total_bytes INTEGER DEFAULT 0,
      UNIQUE(name, parent_name)
    );

    CREATE TABLE IF NOT EXISTS artists (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE COLLATE NOCASE
    );

    CREATE TABLE IF NOT EXISTS modules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      path TEXT NOT NULL UNIQUE,
      filename TEXT NOT NULL,
      extension TEXT,
      format_id INTEGER NOT NULL,
      system TEXT,
      subpath TEXT,
      bytes INTEGER NOT NULL,
      md5 TEXT,
      mtime TEXT,
      is_companion INTEGER DEFAULT 0,
      is_non_audio INTEGER DEFAULT 0,
      first_seen_at INTEGER NOT NULL,
      last_synced_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS module_artists (
      module_id INTEGER NOT NULL,
      artist_id INTEGER NOT NULL,
      role TEXT NOT NULL DEFAULT 'primary',
      PRIMARY KEY (module_id, artist_id, role)
    );

    CREATE TABLE IF NOT EXISTS sync_state (
      task_key TEXT PRIMARY KEY,
      etag TEXT,
      last_modified TEXT,
      entry_count INTEGER DEFAULT 0,
      status TEXT,
      updated_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_modland_modules_format ON modules(format_id);
    CREATE INDEX IF NOT EXISTS idx_modland_modules_ext ON modules(extension);
    CREATE INDEX IF NOT EXISTS idx_modland_modules_md5 ON modules(md5);
    CREATE INDEX IF NOT EXISTS idx_modland_modules_bytes ON modules(bytes);
    CREATE INDEX IF NOT EXISTS idx_modland_modules_synced ON modules(last_synced_at);
    CREATE INDEX IF NOT EXISTS idx_modland_ma_artist ON module_artists(artist_id);

    DROP VIEW IF EXISTS modules_view;
    CREATE VIEW modules_view AS
    SELECT
      m.*,
      f.name AS format_name,
      NULLIF(f.parent_name, '') AS parent_format,
      'https://modland.com/pub/modules/' || m.path AS url
    FROM modules m
    JOIN formats f ON m.format_id = f.id;
  `);
  ensureModlandMtimeColumn(database);
}

function prepareStatements(database) {
  return {
    getSyncState: database.prepare('SELECT * FROM sync_state WHERE task_key = ?'),
    upsertSyncState: database.prepare(`
      INSERT INTO sync_state (task_key, etag, last_modified, entry_count, status, updated_at)
      VALUES (@task_key, @etag, @last_modified, @entry_count, @status, @updated_at)
      ON CONFLICT(task_key) DO UPDATE SET
        etag = excluded.etag,
        last_modified = excluded.last_modified,
        entry_count = excluded.entry_count,
        status = excluded.status,
        updated_at = excluded.updated_at
    `),
    insertFormat: database.prepare(`
      INSERT INTO formats (name, parent_name, system)
      VALUES (?, ?, ?)
      ON CONFLICT(name, parent_name) DO NOTHING
    `),
    getFormatId: database.prepare('SELECT id FROM formats WHERE name = ? AND parent_name = ?'),
    insertArtist: database.prepare('INSERT OR IGNORE INTO artists (name) VALUES (?)'),
    getArtistId: database.prepare('SELECT id FROM artists WHERE name = ?'),
    hasModule: database.prepare('SELECT id FROM modules WHERE path = ?'),
    upsertModule: database.prepare(`
      INSERT INTO modules (
        path, filename, extension, format_id, system, subpath, bytes, md5,
        is_companion, is_non_audio, first_seen_at, last_synced_at
      ) VALUES (
        @path, @filename, @extension, @format_id, @system, @subpath, @bytes, @md5,
        @is_companion, @is_non_audio, @now, @now
      )
      ON CONFLICT(path) DO UPDATE SET
        filename = excluded.filename,
        extension = excluded.extension,
        format_id = excluded.format_id,
        system = excluded.system,
        subpath = excluded.subpath,
        bytes = excluded.bytes,
        md5 = COALESCE(excluded.md5, modules.md5),
        mtime = CASE
          WHEN modules.bytes != excluded.bytes
            OR (excluded.md5 IS NOT NULL AND modules.md5 IS NOT NULL AND modules.md5 != excluded.md5)
          THEN NULL
          ELSE modules.mtime
        END,
        is_companion = excluded.is_companion,
        is_non_audio = excluded.is_non_audio,
        last_synced_at = excluded.last_synced_at
      RETURNING id
    `),
    deleteModuleArtists: database.prepare('DELETE FROM module_artists WHERE module_id = ?'),
    insertModuleArtist: database.prepare(`
      INSERT OR IGNORE INTO module_artists (module_id, artist_id, role)
      VALUES (?, ?, ?)
    `),
  };
}

const stats = {
  startedAt: Date.now(),
  totalLines: 0,
  excludedLines: 0,
  md5Matched: 0,
  inserted: 0,
  updated: 0,
  pruned: 0,
  skippedUnchanged: false,
  outcome: 'completed',
};

let stopRequested = false;
let activeAbortController = null;

function handleSignal(sig) {
  if (!stopRequested) {
    stopRequested = true;
    console.log(chalk.yellow(`\n▪ Received ${sig}. Stopping cleanly...`));
    if (activeAbortController) activeAbortController.abort();
  } else {
    closeDb();
    process.exit(130);
  }
}

process.on('SIGINT', () => handleSignal('SIGINT'));
process.on('SIGTERM', () => handleSignal('SIGTERM'));

/**
 * Extract extension (or Amiga prefix token) and companion/non-audio flags from filename.
 */
function classifyFilename(filename) {
  const dotIdx = filename.lastIndexOf('.');
  const firstDotIdx = filename.indexOf('.');
  let extension = null;
  let isCompanion = 0;
  let isNonAudio = 0;

  if (firstDotIdx > 0) {
    const prefix = filename.slice(0, firstDotIdx).toLowerCase();
    const suffix = dotIdx > 0 ? filename.slice(dotIdx + 1).toLowerCase() : '';
    if (AMIGA_PREFIX_TOKENS.has(prefix) && !KNOWN_AUDIO_SUFFIXES.has(suffix) && !NON_AUDIO_EXTS.has(suffix)) {
      extension = prefix;
      if (prefix === 'smpl' || prefix === 'smp') isCompanion = 1;
    } else if (dotIdx > 0) {
      extension = suffix;
    }
  }

  if (extension) {
    if (COMPANION_EXTS.has(extension)) isCompanion = 1;
    if (NON_AUDIO_EXTS.has(extension)) isNonAudio = 1;
  }

  return { extension, isCompanion, isNonAudio };
}

/**
 * Parse one Modland relative path into normalized format, system, artists, and subpath.
 */
function parseModlandPath(relPath) {
  const segs = relPath.split('/');
  const filename = segs[segs.length - 1];
  const top = segs[0];

  let formatName = top;
  let parentName = '';
  let system = null;
  let artistIdx = 1;
  let explicitArtist = null;

  if (segs.length === 2) {
    if (top === 'Ashley Hogg') explicitArtist = 'Ashley Hogg';
    artistIdx = 99;
  } else if (top === 'Ad Lib' && segs.length >= 3) {
    parentName = 'Ad Lib';
    formatName = segs[1];
    system = 'PC AdLib';
    artistIdx = 2;
  } else if (top === 'Spectrum' && segs.length >= 3) {
    parentName = 'Spectrum';
    formatName = segs[1];
    system = 'ZX Spectrum';
    artistIdx = 2;
  } else if (top === 'Video Game Music' && segs.length >= 3) {
    formatName = 'Video Game Music';
    system = segs[1];
    artistIdx = 2;
  } else if (top === 'HVSC' && segs.length >= 3) {
    formatName = 'HVSC';
    system = 'Commodore 64';
    artistIdx = segs[1] === 'MUSICIANS' && segs.length >= 5 ? 3 : -1;
  }

  const artists = [];
  if (explicitArtist) {
    artists.push({ name: explicitArtist, role: 'primary' });
  } else if (artistIdx >= 0 && artistIdx < segs.length - 1) {
    const primary = segs[artistIdx];
    if (primary && primary !== '_unknown') {
      artists.push({ name: primary, role: 'primary' });
    }
  }

  const subpathParts = [];
  const subStart = artistIdx >= 0 ? Math.min(artistIdx + 1, segs.length - 1) : 1;
  for (let i = subStart; i < segs.length - 1; i++) {
    const seg = segs[i];
    if (seg.startsWith('coop-')) {
      const partner = seg.slice(5).trim();
      if (partner) artists.push({ name: partner, role: 'coop' });
    } else if (seg) {
      subpathParts.push(seg);
    }
  }

  const { extension, isCompanion, isNonAudio } = classifyFilename(filename);
  return {
    filename,
    extension,
    formatName,
    parentName,
    system,
    subpath: subpathParts.length > 0 ? subpathParts.join('/') : null,
    artists,
    isCompanion,
    isNonAudio,
  };
}

async function headMetadata(url) {
  const res = await axios.head(url, { timeout: 15000 });
  return {
    etag: res.headers.etag || null,
    lastModified: res.headers['last-modified'] || null,
    contentLength: parseInt(res.headers['content-length'] || '0', 10),
  };
}

/**
 * Download a single-entry zip archive and return its extracted UTF-8 text.
 */
async function downloadAndExtractZipText(url, label) {
  activeAbortController = new AbortController();
  const res = await axios.get(url, {
    responseType: 'arraybuffer',
    timeout: 60000,
    signal: activeAbortController.signal,
  });
  activeAbortController = null;

  const zipBuf = Buffer.from(res.data);
  if (options.verbose) {
    console.log(chalk.dim(`  Downloaded ${label} (${formatBytes(zipBuf.length)})`));
  }
  const archive = await unzipper.Open.buffer(zipBuf);
  const fileBuf = await archive.files[0].buffer();
  return fileBuf.toString('utf8');
}

function getOrCreateFormatId(cache, name, parentName, system) {
  const key = `${parentName}\0${name}`;
  let id = cache.get(key);
  if (id !== undefined) return id;
  statements.insertFormat.run(name, parentName, system);
  id = statements.getFormatId.get(name, parentName).id;
  cache.set(key, id);
  return id;
}

function getOrCreateArtistId(cache, name) {
  const key = name.toLowerCase();
  let id = cache.get(key);
  if (id !== undefined) return id;
  statements.insertArtist.run(name);
  id = statements.getArtistId.get(name).id;
  cache.set(key, id);
  return id;
}

function formatDuration(ms) {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

function printSummary() {
  const elapsedMs = Date.now() - stats.startedAt;
  const totals = db.prepare('SELECT COUNT(*) AS c, COALESCE(SUM(bytes), 0) AS b FROM modules').get();
  const totalFormats = db.prepare('SELECT COUNT(*) AS c FROM formats').get().c;
  const totalArtists = db.prepare('SELECT COUNT(*) AS c FROM artists').get().c;
  const withMd5 = db.prepare('SELECT COUNT(*) AS c FROM modules WHERE md5 IS NOT NULL').get().c;
  const companions = db.prepare('SELECT COUNT(*) AS c FROM modules WHERE is_companion = 1').get().c;
  const topFormats = db.prepare(
    'SELECT name, parent_name, file_count FROM formats ORDER BY file_count DESC LIMIT 6'
  ).all();
  const topExts = db.prepare(
    "SELECT COALESCE(extension, '(none)') AS ext, COUNT(*) AS count FROM modules GROUP BY ext ORDER BY count DESC LIMIT 8"
  ).all();

  let dbBytes = 0;
  for (const suffix of ['', '-wal', '-shm']) {
    const f = dbPath + suffix;
    if (fs.existsSync(f)) dbBytes += fs.statSync(f).size;
  }

  const badge = stats.skippedUnchanged
    ? chalk.green.bold('✔ UP TO DATE (ETAG MATCHED)')
    : stopRequested
      ? chalk.yellow.bold('⚠ INTERRUPTED')
      : chalk.green.bold('✔ COMPLETED');

  console.log('\n' + chalk.bold('================= Modland Mirror Summary =================='));
  console.log(`Status:          ${badge}`);
  console.log(`Duration:        ${formatDuration(elapsedMs)}`);
  if (!stats.skippedUnchanged) {
    console.log(
      `This Run:        ${stats.totalLines.toLocaleString()} parsed, ` +
      `${stats.excludedLines.toLocaleString()} excluded (${[...excludedTopDirs].join(',') || 'none'}), ` +
      `+${stats.inserted.toLocaleString()} new / ${stats.updated.toLocaleString()} updated` +
      (stats.pruned ? `, ${stats.pruned.toLocaleString()} pruned` : '')
    );
  }
  console.log(`Mirror DB:       ${chalk.cyan(path.relative(ROOT_DIR, dbPath))} (${formatBytes(dbBytes)})`);
  console.log(
    `Totals in DB:    ${chalk.bold(totals.c.toLocaleString())} files (${formatBytes(totals.b)}), ` +
    `${totalFormats.toLocaleString()} formats, ${totalArtists.toLocaleString()} artists`
  );
  console.log(
    `Classification:  ${withMd5.toLocaleString()} with MD5, ${companions.toLocaleString()} companion files`
  );
  if (topFormats.length > 0) {
    console.log(
      `Top Formats:     ${topFormats.map(f => `${f.parent_name ? `${f.parent_name}/` : ''}${f.name}:${f.file_count.toLocaleString()}`).join('  ')}`
    );
  }
  if (topExts.length > 0) {
    console.log(
      `Top Extensions:  ${topExts.map(e => `.${e.ext}:${e.count.toLocaleString()}`).join('  ')}`
    );
  }
  console.log(chalk.bold('==========================================================='));
}

function closeDb() {
  try {
    db.pragma('wal_checkpoint(TRUNCATE)');
    db.close();
  } catch {
    // Ignore errors during forced shutdown
  }
}

async function main() {
  const allmodsUrl = `${mirrorBase}/allmods.zip`;
  const md5Url = `${mirrorBase}/pub/documents/allmods_md5.zip`;

  try {
    console.log(chalk.cyan(`▸ Checking Modland index headers at ${mirrorBase}...`));
    const headAllmods = await headMetadata(allmodsUrl);
    const savedAllmods = statements.getSyncState.get('allmods.zip');
    const savedExcludes = statements.getSyncState.get('config:exclude')?.etag || '';
    const currExcludes = [...excludedTopDirs].sort().join(',');

    if (
      !options.force &&
      limit === 0 &&
      savedAllmods?.status === 'done' &&
      savedAllmods.etag &&
      savedAllmods.etag === headAllmods.etag &&
      savedExcludes === currExcludes
    ) {
      stats.skippedUnchanged = true;
      return;
    }

    console.log(chalk.cyan(`▸ Downloading allmods.zip (${formatBytes(headAllmods.contentLength)})...`));
    const allmodsText = await downloadAndExtractZipText(allmodsUrl, 'allmods.zip');
    if (stopRequested) return;

    const md5Map = new Map();
    let headMd5 = null;
    if (!options.skipMd5) {
      headMd5 = await headMetadata(md5Url);
      console.log(chalk.cyan(`▸ Downloading allmods_md5.zip (${formatBytes(headMd5.contentLength)})...`));
      const md5Text = await downloadAndExtractZipText(md5Url, 'allmods_md5.zip');
      if (stopRequested) return;
      for (const line of md5Text.split(/\r?\n/)) {
        if (line.length < 34) continue;
        const hash = line.slice(0, 32);
        const relPath = line.slice(33);
        if (relPath) md5Map.set(relPath, hash);
      }
      console.log(chalk.green(`✔ Loaded ${md5Map.size.toLocaleString()} MD5 hashes.`));
    }

    const formatCache = new Map(
      db.prepare('SELECT id, name, parent_name FROM formats').all().map(r => [`${r.parent_name}\0${r.name}`, r.id])
    );
    const artistCache = new Map(
      db.prepare('SELECT id, name FROM artists').all().map(r => [r.name.toLowerCase(), r.id])
    );

    const runTimestamp = Math.floor(Date.now() / 1000);
    const lines = allmodsText.split(/\r?\n/);
    const batch = [];
    const BATCH_SIZE = 5000;

    const flushBatch = db.transaction((items) => {
      for (const item of items) {
        const existed = Boolean(statements.hasModule.get(item.path));
        const formatId = getOrCreateFormatId(formatCache, item.parsed.formatName, item.parsed.parentName, item.parsed.system);
        const row = statements.upsertModule.get({
          path: item.path,
          filename: item.parsed.filename,
          extension: item.parsed.extension,
          format_id: formatId,
          system: item.parsed.system,
          subpath: item.parsed.subpath,
          bytes: item.bytes,
          md5: item.md5,
          is_companion: item.parsed.isCompanion,
          is_non_audio: item.parsed.isNonAudio,
          now: runTimestamp,
        });
        if (existed) stats.updated++;
        else stats.inserted++;

        statements.deleteModuleArtists.run(row.id);
        for (const artist of item.parsed.artists) {
          const artistId = getOrCreateArtistId(artistCache, artist.name);
          statements.insertModuleArtist.run(row.id, artistId, artist.role);
        }
      }
    });

    console.log(chalk.cyan('▸ Ingesting entries into server/modland.db...'));
    for (const line of lines) {
      if (stopRequested) break;
      if (!line) continue;
      const tabIdx = line.indexOf('\t');
      if (tabIdx === -1) continue;

      const bytes = parseInt(line.slice(0, tabIdx), 10);
      const relPath = line.slice(tabIdx + 1);
      if (!Number.isFinite(bytes) || !relPath) continue;

      const topDir = relPath.split('/', 1)[0];
      if (excludedTopDirs.has(topDir)) {
        stats.excludedLines++;
        continue;
      }

      const md5 = md5Map.get(relPath) || null;
      if (md5) stats.md5Matched++;

      batch.push({
        path: relPath,
        bytes,
        md5,
        parsed: parseModlandPath(relPath),
      });
      stats.totalLines++;

      if (batch.length >= BATCH_SIZE) {
        flushBatch(batch.splice(0, batch.length));
        if (options.verbose) {
          console.log(`  ingested ${stats.totalLines.toLocaleString()} files...`);
        }
      }

      if (limit > 0 && stats.totalLines >= limit) break;
    }

    if (batch.length > 0 && !stopRequested) {
      flushBatch(batch.splice(0, batch.length));
    }

    if (!stopRequested && options.prune && limit === 0) {
      const pruneTx = db.transaction(() => {
        db.prepare('DELETE FROM module_artists WHERE module_id IN (SELECT id FROM modules WHERE last_synced_at < ?)').run(runTimestamp);
        const res = db.prepare('DELETE FROM modules WHERE last_synced_at < ?').run(runTimestamp);
        stats.pruned = res.changes;
      });
      pruneTx();
    }

    // Recompute format counts & delete empty formats
    db.transaction(() => {
      db.exec(`
        UPDATE formats SET
          file_count = COALESCE((SELECT COUNT(*) FROM modules m WHERE m.format_id = formats.id), 0),
          total_bytes = COALESCE((SELECT SUM(bytes) FROM modules m WHERE m.format_id = formats.id), 0);
        DELETE FROM formats WHERE file_count = 0;
      `);
    })();

    if (!stopRequested && limit === 0) {
      const now = Math.floor(Date.now() / 1000);
      statements.upsertSyncState.run({
        task_key: 'allmods.zip',
        etag: headAllmods.etag,
        last_modified: headAllmods.lastModified,
        entry_count: stats.totalLines,
        status: 'done',
        updated_at: now,
      });
      if (headMd5) {
        statements.upsertSyncState.run({
          task_key: 'allmods_md5.zip',
          etag: headMd5.etag,
          last_modified: headMd5.lastModified,
          entry_count: md5Map.size,
          status: 'done',
          updated_at: now,
        });
      }
      statements.upsertSyncState.run({
        task_key: 'config:exclude',
        etag: currExcludes,
        last_modified: null,
        entry_count: stats.excludedLines,
        status: 'done',
        updated_at: now,
      });
    }
  } finally {
    printSummary();
    closeDb();
  }
}

main();
