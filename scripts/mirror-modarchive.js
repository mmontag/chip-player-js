#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const chalk = require('chalk');
const { Command } = require('commander');
const Database = require('better-sqlite3');
const { XMLParser } = require('fast-xml-parser');
const dotenv = require('dotenv');

const ROOT_DIR = path.resolve(__dirname, '..');
dotenv.config({ path: path.join(ROOT_DIR, '.env.local'), override: true, quiet: true });
dotenv.config({ path: path.join(ROOT_DIR, '.env'), quiet: true });

const API_ENDPOINT = 'https://api.modarchive.org/xml-tools.php';
const ALL_BUCKETS = [
  ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
  '1_9',
  '_',
];
const ARRAY_TAGS = new Set([
  'parent',
  'child',
  'module',
  'artist',
  'guessed_artist',
  'member',
]);
const MONTHS = {
  jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
  jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12',
};

const program = new Command();
program
  .name('mirror-modarchive')
  .description('Resumably mirrors ModArchive XML API metadata into a standalone SQLite database.')
  .option('--db <path>', 'Path to SQLite mirror database', path.resolve(__dirname, '../server/modarchive.db'))
  .option('--api-key <key>', 'ModArchive XML API key (defaults to MODARCHIVE_API_KEY env var)')
  .option('--mode <mode>', 'Sync mode: full | incremental | genres | favourites', 'full')
  .option('--buckets <list>', 'Comma-separated list of view_by_list buckets (e.g. A,B,1_9,_)', '')
  .option('--delay-ms <ms>', 'Minimum delay between API requests in milliseconds', '300')
  .option('--rate <rps>', 'Max API requests per second (e.g. 2, 0.5); enforces min interval', '0')
  .option('--jitter-ms <ms>', 'Random jitter (0..ms) added to each throttle wait', '0')
  .option('--quota-buffer <n>', 'Stop when remaining monthly requests fall to or below this threshold', '500')
  .option('--limit <n>', 'Max API requests to perform in this run (0 = unlimited)', '0')
  .option('--reset-state', 'Reset crawl progress (keeps existing rows via upsert)', false)
  .option('-v, --verbose', 'Verbose per-page logging', false)
  .parse(process.argv);

const options = program.opts();
const apiKey = options.apiKey || process.env.MODARCHIVE_API_KEY;
if (!apiKey) {
  console.error(chalk.red('Missing ModArchive API key. Set MODARCHIVE_API_KEY in .env.local or pass --api-key.'));
  process.exit(1);
}

const VALID_MODES = new Set(['full', 'incremental', 'genres', 'favourites']);
if (!VALID_MODES.has(options.mode)) {
  console.error(chalk.red(`Invalid --mode "${options.mode}". Expected one of: ${[...VALID_MODES].join(', ')}`));
  process.exit(1);
}

const delayMs = Math.max(0, parseInt(options.delayMs, 10) || 0);
const maxRate = Math.max(0, parseFloat(options.rate) || 0);
const rateIntervalMs = maxRate > 0 ? Math.ceil(1000 / maxRate) : 0;
const jitterMs = Math.max(0, parseInt(options.jitterMs, 10) || 0);
const quotaBuffer = Math.max(0, parseInt(options.quotaBuffer, 10) || 0);
const requestLimit = Math.max(0, parseInt(options.limit, 10) || 0);
const dbPath = path.resolve(options.db);

fs.mkdirSync(path.dirname(dbPath), { recursive: true });
const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');

initSchema(db);

if (options.resetState) {
  db.exec('DELETE FROM sync_state');
  console.log(chalk.yellow('▪ Reset crawl progress in sync_state (existing rows preserved).'));
}

const xmlParser = new XMLParser({
  ignoreAttributes: true,
  parseTagValue: false,
  trimValues: true,
  isArray: (tagName) => ARRAY_TAGS.has(tagName),
});

const statements = prepareStatements(db);

/**
 * Initialize standalone ModArchive mirror schema and indexes.
 */
function initSchema(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS genres (
      id INTEGER PRIMARY KEY,
      parent_id INTEGER,
      name TEXT NOT NULL,
      file_count INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS licenses (
      id TEXT PRIMARY KEY,
      title TEXT,
      description TEXT,
      image_url TEXT,
      deed_url TEXT,
      legal_url TEXT
    );

    CREATE TABLE IF NOT EXISTS artists (
      id INTEGER PRIMARY KEY,
      alias TEXT,
      updated_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS modules (
      id INTEGER PRIMARY KEY,
      filename TEXT NOT NULL,
      format TEXT NOT NULL,
      upload_timestamp INTEGER,
      md5 TEXT,
      bytes INTEGER,
      hits INTEGER DEFAULT 0,
      favoured INTEGER DEFAULT 0,
      songtitle TEXT,
      hidetext INTEGER DEFAULT 0,
      comment TEXT,
      instruments TEXT,
      genre_id INTEGER DEFAULT 0,
      channels INTEGER,
      featured_state TEXT,
      featured_timestamp INTEGER,
      comment_rating REAL,
      comment_total INTEGER DEFAULT 0,
      review_rating REAL,
      review_total INTEGER DEFAULT 0,
      license_id TEXT,
      merged_into_id INTEGER,
      first_seen_at INTEGER NOT NULL,
      last_synced_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS module_artists (
      module_id INTEGER NOT NULL,
      artist_id INTEGER NOT NULL,
      module_description TEXT,
      PRIMARY KEY (module_id, artist_id)
    );

    CREATE TABLE IF NOT EXISTS module_guessed_artists (
      module_id INTEGER NOT NULL,
      alias TEXT NOT NULL,
      PRIMARY KEY (module_id, alias)
    );

    CREATE TABLE IF NOT EXISTS members (
      id INTEGER PRIMARY KEY,
      alias TEXT,
      website TEXT,
      last_seen TEXT,
      registered TEXT,
      is_artist INTEGER DEFAULT 0,
      fav_count INTEGER DEFAULT 0,
      updated_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS member_favourites (
      member_id INTEGER NOT NULL,
      module_id INTEGER NOT NULL,
      added_at TEXT,
      PRIMARY KEY (member_id, module_id)
    );

    CREATE TABLE IF NOT EXISTS sync_state (
      task_key TEXT PRIMARY KEY,
      last_completed_page INTEGER DEFAULT 0,
      total_pages INTEGER,
      status TEXT DEFAULT 'pending',
      updated_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_modules_format ON modules(format);
    CREATE INDEX IF NOT EXISTS idx_modules_md5 ON modules(md5);
    CREATE INDEX IF NOT EXISTS idx_modules_genre ON modules(genre_id);
    CREATE INDEX IF NOT EXISTS idx_modules_hits ON modules(hits DESC);
    CREATE INDEX IF NOT EXISTS idx_modules_favoured ON modules(favoured DESC);
    CREATE INDEX IF NOT EXISTS idx_module_artists_artist ON module_artists(artist_id);
  `);

  database.exec('DROP VIEW IF EXISTS modules_view');

  const moduleCols = new Set(database.pragma('table_info(modules)').map(c => c.name));
  if (moduleCols.has('license_title')) {
    database.exec(`
      INSERT OR IGNORE INTO licenses (id, title, description, image_url, deed_url, legal_url)
      SELECT DISTINCT license_id, license_title, license_description, license_image_url, license_deed_url, license_legal_url
      FROM modules
      WHERE license_id IS NOT NULL
    `);
  }

  for (const [table, cols] of [
    ['artists', ['profile', 'image_url', 'image_url_thumb', 'image_url_icon']],
    ['members', ['profile', 'permalink', 'image_url', 'image_url_thumb', 'image_url_icon']],
    ['modules', [
      'url', 'infopage', 'upload_date_str', 'size_str', 'genre_text', 'featured_date_str',
      'license_title', 'license_description', 'license_image_url', 'license_deed_url', 'license_legal_url',
    ]],
  ]) {
    const existing = new Set(database.pragma(`table_info(${table})`).map(c => c.name));
    for (const col of cols) {
      if (existing.has(col)) {
        database.exec(`ALTER TABLE ${table} DROP COLUMN ${col}`);
      }
    }
  }

  // Normalize any existing member date strings to ISO YYYY-MM-DD
  const memberRows = database.prepare('SELECT id, last_seen, registered FROM members').all();
  if (memberRows.length > 0) {
    const updateDates = database.prepare('UPDATE members SET last_seen = ?, registered = ? WHERE id = ?');
    database.transaction(() => {
      for (const r of memberRows) {
        const nextSeen = parseModArchiveDate(r.last_seen);
        const nextReg = parseModArchiveDate(r.registered);
        if (nextSeen !== r.last_seen || nextReg !== r.registered) {
          updateDates.run(nextSeen, nextReg, r.id);
        }
      }
    })();
  }

  database.exec(`
    CREATE VIEW modules_view AS
    SELECT
      m.*,
      'https://api.modarchive.org/downloads.php?moduleid=' || m.id || '#' || m.filename AS url,
      'https://modarchive.org/module.php?' || m.id AS infopage,
      COALESCE(g.name, 'n/a') AS genre_text,
      l.title AS license_title,
      l.description AS license_description,
      l.image_url AS license_image_url,
      l.deed_url AS license_deed_url,
      l.legal_url AS license_legal_url
    FROM modules m
    LEFT JOIN genres g ON m.genre_id = g.id
    LEFT JOIN licenses l ON m.license_id = l.id
  `);
}

/**
 * Prepare reusable SQLite statements for batched transactional upserts.
 */
function prepareStatements(database) {
  return {
    upsertGenre: database.prepare(`
      INSERT INTO genres (id, parent_id, name, file_count)
      VALUES (@id, @parent_id, @name, @file_count)
      ON CONFLICT(id) DO UPDATE SET
        parent_id = excluded.parent_id,
        name = excluded.name,
        file_count = excluded.file_count
    `),
    upsertLicense: database.prepare(`
      INSERT INTO licenses (id, title, description, image_url, deed_url, legal_url)
      VALUES (@id, @title, @description, @image_url, @deed_url, @legal_url)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        description = excluded.description,
        image_url = excluded.image_url,
        deed_url = excluded.deed_url,
        legal_url = excluded.legal_url
    `),
    upsertArtist: database.prepare(`
      INSERT INTO artists (id, alias, updated_at)
      VALUES (@id, @alias, @updated_at)
      ON CONFLICT(id) DO UPDATE SET
        alias = excluded.alias,
        updated_at = excluded.updated_at
    `),
    hasModule: database.prepare('SELECT 1 FROM modules WHERE id = ?'),
    upsertModule: database.prepare(`
      INSERT INTO modules (
        id, filename, format, upload_timestamp, md5, bytes, hits, favoured,
        songtitle, hidetext, comment, instruments, genre_id, channels,
        featured_state, featured_timestamp, comment_rating, comment_total,
        review_rating, review_total, license_id, first_seen_at, last_synced_at
      ) VALUES (
        @id, @filename, @format, @upload_timestamp, @md5, @bytes, @hits, @favoured,
        @songtitle, @hidetext, @comment, @instruments, @genre_id, @channels,
        @featured_state, @featured_timestamp, @comment_rating, @comment_total,
        @review_rating, @review_total, @license_id, @now, @now
      )
      ON CONFLICT(id) DO UPDATE SET
        filename = excluded.filename,
        format = excluded.format,
        upload_timestamp = excluded.upload_timestamp,
        md5 = excluded.md5,
        bytes = excluded.bytes,
        hits = excluded.hits,
        favoured = excluded.favoured,
        songtitle = excluded.songtitle,
        hidetext = excluded.hidetext,
        comment = excluded.comment,
        instruments = excluded.instruments,
        genre_id = excluded.genre_id,
        channels = excluded.channels,
        featured_state = excluded.featured_state,
        featured_timestamp = excluded.featured_timestamp,
        comment_rating = excluded.comment_rating,
        comment_total = excluded.comment_total,
        review_rating = excluded.review_rating,
        review_total = excluded.review_total,
        license_id = excluded.license_id,
        last_synced_at = excluded.last_synced_at
    `),
    deleteModuleArtists: database.prepare('DELETE FROM module_artists WHERE module_id = ?'),
    insertModuleArtist: database.prepare(`
      INSERT OR REPLACE INTO module_artists (module_id, artist_id, module_description)
      VALUES (?, ?, ?)
    `),
    deleteGuessedArtists: database.prepare('DELETE FROM module_guessed_artists WHERE module_id = ?'),
    insertGuessedArtist: database.prepare(`
      INSERT OR IGNORE INTO module_guessed_artists (module_id, alias)
      VALUES (?, ?)
    `),
    upsertMember: database.prepare(`
      INSERT INTO members (
        id, alias, website, last_seen, registered, is_artist, fav_count, updated_at
      ) VALUES (
        @id, @alias, @website, @last_seen, @registered, @is_artist, @fav_count, @updated_at
      )
      ON CONFLICT(id) DO UPDATE SET
        alias = excluded.alias,
        website = excluded.website,
        last_seen = excluded.last_seen,
        registered = excluded.registered,
        is_artist = excluded.is_artist,
        fav_count = excluded.fav_count,
        updated_at = excluded.updated_at
    `),
    getSyncState: database.prepare('SELECT * FROM sync_state WHERE task_key = ?'),
    upsertSyncState: database.prepare(`
      INSERT INTO sync_state (task_key, last_completed_page, total_pages, status, updated_at)
      VALUES (@task_key, @last_completed_page, @total_pages, @status, @updated_at)
      ON CONFLICT(task_key) DO UPDATE SET
        last_completed_page = excluded.last_completed_page,
        total_pages = COALESCE(excluded.total_pages, sync_state.total_pages),
        status = excluded.status,
        updated_at = excluded.updated_at
    `),
  };
}

function toInt(val, fallback = null) {
  if (val === undefined || val === null || val === '') return fallback;
  const n = parseInt(val, 10);
  return Number.isFinite(n) ? n : fallback;
}

function toFloat(val, fallback = null) {
  if (val === undefined || val === null || val === '') return fallback;
  const n = parseFloat(val);
  return Number.isFinite(n) ? n : fallback;
}

function toText(val) {
  if (val === undefined || val === null) return null;
  return String(val);
}

function nonEmptyText(val) {
  const s = toText(val);
  return s === '' ? null : s;
}

/**
 * Parse ModArchive date strings (e.g. "25th Nov 2026") into ISO YYYY-MM-DD.
 */
function parseModArchiveDate(val) {
  const s = nonEmptyText(val);
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const m = s.match(/^(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3})[a-z]*\s+(\d{4})$/);
  if (!m) return s;
  const month = MONTHS[m[2].toLowerCase()];
  if (!month) return s;
  return `${m[3]}-${month}-${m[1].padStart(2, '0')}`;
}

// Runtime session tracking
const stats = {
  startedAt: Date.now(),
  requestsCounted: 0,
  pagesProcessed: 0,
  modulesInserted: 0,
  modulesUpdated: 0,
  artistsUpserted: 0,
  membersUpserted: 0,
  genresUpserted: 0,
  retries: 0,
  outcome: 'completed', // completed | interrupted | limit_reached | quota_buffer | error
  quotaStart: null,
  quotaEnd: null,
  lastBucket: null,
};

let stopRequested = false;
let activeAbortController = null;
let cancelSleep = null;
let signalCount = 0;
let lastRequestStartedAt = 0;
let lastRequestFinishedAt = 0;

function handleSignal(sig) {
  signalCount++;
  if (signalCount === 1) {
    stopRequested = true;
    console.log(chalk.yellow(`\n▪ Received ${sig}. Stopping cleanly after current page checkpoint...`));
    if (activeAbortController) activeAbortController.abort();
    if (cancelSleep) cancelSleep();
  } else {
    console.log(chalk.red('\n✕ Forced exit requested. Closing database...'));
    closeDb();
    process.exit(130);
  }
}

process.on('SIGINT', () => handleSignal('SIGINT'));
process.on('SIGTERM', () => handleSignal('SIGTERM'));

function sleep(ms) {
  if (ms <= 0 || stopRequested) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      cancelSleep = null;
      resolve();
    }, ms);
    cancelSleep = () => {
      clearTimeout(timer);
      cancelSleep = null;
      resolve();
    };
  });
}

class ApiError extends Error {
  constructor(message, code = 'API_ERROR') {
    super(message);
    this.code = code;
  }
}

function parseRetryAfterMs(headerVal) {
  if (!headerVal) return 0;
  const secs = Number(headerVal);
  if (Number.isFinite(secs) && secs > 0) return Math.ceil(secs * 1000);
  const dateMs = Date.parse(headerVal);
  return Number.isFinite(dateMs) ? Math.max(0, dateMs - Date.now()) : 0;
}

/**
 * Wait until both --delay-ms (post-response gap) and --rate (start-to-start interval) are satisfied.
 */
async function waitForThrottle() {
  if (lastRequestStartedAt === 0 && lastRequestFinishedAt === 0) return;
  const now = Date.now();
  const gapWait = delayMs > 0 ? Math.max(0, lastRequestFinishedAt + delayMs - now) : 0;
  const rateWait = rateIntervalMs > 0 ? Math.max(0, lastRequestStartedAt + rateIntervalMs - now) : 0;
  const jitter = jitterMs > 0 ? Math.floor(Math.random() * (jitterMs + 1)) : 0;
  const waitMs = Math.max(gapWait, rateWait) + (Math.max(gapWait, rateWait) > 0 ? jitter : 0);
  if (waitMs > 0) await sleep(waitMs);
}

/**
 * Fetch and parse one XML endpoint from ModArchive with throttling and retry on transient errors.
 */
async function fetchApiXml(params, { countsAgainstQuota = true } = {}) {
  const maxRetries = 4;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    await waitForThrottle();
    if (stopRequested) return null;
    activeAbortController = new AbortController();
    lastRequestStartedAt = Date.now();
    let res;
    try {
      res = await axios.get(API_ENDPOINT, {
        params: { key: apiKey, ...params },
        responseType: 'text',
        timeout: 25000,
        signal: activeAbortController.signal,
      });
    } catch (err) {
      activeAbortController = null;
      lastRequestFinishedAt = Date.now();
      if (stopRequested || err.name === 'CanceledError' || err.code === 'ERR_CANCELED') {
        return null;
      }
      const status = err.response?.status;
      const retryable = !status || status >= 500 || status === 429 || err.code === 'ECONNRESET' || err.code === 'ETIMEDOUT';
      if (retryable && attempt < maxRetries) {
        stats.retries++;
        const retryAfter = parseRetryAfterMs(err.response?.headers?.['retry-after']);
        const backoff = Math.max(retryAfter, Math.min(1000 * Math.pow(2, attempt), 16000));
        console.warn(chalk.yellow(`⚠ Request failed (${err.message}); retrying in ${backoff}ms...`));
        await sleep(backoff);
        continue;
      }
      throw err;
    }
    activeAbortController = null;
    lastRequestFinishedAt = Date.now();

    if (countsAgainstQuota) stats.requestsCounted++;
    const parsed = xmlParser.parse(res.data);
    const root = parsed?.modarchive;
    if (!root) {
      throw new ApiError(`Unexpected XML response for ${params.request}`);
    }
    if (root.error) {
      throw new ApiError(String(root.error));
    }
    return root;
  }
  return null;
}

/**
 * Query current API quota without incrementing ModArchive's request counter.
 */
async function fetchQuota() {
  const root = await fetchApiXml({ request: 'view_requests' }, { countsAgainstQuota: false });
  if (!root?.requests) return null;
  const max = toInt(root.requests.maximum, 0);
  const current = toInt(root.requests.current, 0);
  return { max, current, remaining: Math.max(0, max - current) };
}

function canContinueQuota() {
  if (requestLimit > 0 && stats.requestsCounted >= requestLimit) {
    stats.outcome = 'limit_reached';
    return false;
  }
  if (stats.quotaStart) {
    const estRemaining = stats.quotaStart.remaining - stats.requestsCounted;
    if (estRemaining <= quotaBuffer) {
      stats.outcome = 'quota_buffer';
      return false;
    }
  }
  return true;
}

/**
 * Persist all genre categories from request=view_genres.
 */
async function syncGenres() {
  if (!canContinueQuota() || stopRequested) return;
  console.log(chalk.cyan('▸ Fetching genre list (request=view_genres)...'));
  const root = await fetchApiXml({ request: 'view_genres' });
  if (!root) return;

  const parents = root.parent || [];
  const tx = db.transaction(() => {
    let count = 0;
    for (const p of parents) {
      const parentId = toInt(p.id);
      if (!parentId) continue;
      statements.upsertGenre.run({
        id: parentId,
        parent_id: null,
        name: toText(p.text) || '',
        file_count: toInt(p.files, 0),
      });
      count++;
      for (const c of (p.children?.child || [])) {
        const childId = toInt(c.id);
        if (!childId) continue;
        statements.upsertGenre.run({
          id: childId,
          parent_id: parentId,
          name: toText(c.text) || '',
          file_count: toInt(c.files, 0),
        });
        count++;
      }
    }
    stats.genresUpserted += count;
  });
  tx();
  console.log(chalk.green(`✔ Synced ${stats.genresUpserted} genres.`));
}

/**
 * Upsert a page of <module> records and advance sync_state atomically.
 */
const persistModulePage = db.transaction((modules, taskKey, page, totalPages, isDone) => {
  const now = Math.floor(Date.now() / 1000);
  for (const m of modules) {
    const id = toInt(m.id);
    if (!id) continue;

    const licenseId = nonEmptyText(m.license?.licenseid);
    if (licenseId) {
      statements.upsertLicense.run({
        id: licenseId,
        title: nonEmptyText(m.license?.title),
        description: nonEmptyText(m.license?.description),
        image_url: nonEmptyText(m.license?.imageurl),
        deed_url: nonEmptyText(m.license?.deedurl),
        legal_url: nonEmptyText(m.license?.legalurl),
      });
    }

    const existed = Boolean(statements.hasModule.get(id));
    statements.upsertModule.run({
      id,
      filename: toText(m.filename) || '',
      format: toText(m.format) || '',
      upload_timestamp: toInt(m.timestamp),
      md5: nonEmptyText(m.hash),
      bytes: toInt(m.bytes),
      hits: toInt(m.hits, 0),
      favoured: toInt(m.favourites?.favoured, 0),
      songtitle: nonEmptyText(m.songtitle),
      hidetext: toInt(m.hidetext, 0),
      comment: nonEmptyText(m.comment),
      instruments: nonEmptyText(m.instruments),
      genre_id: toInt(m.genreid, 0),
      channels: toInt(m.channels),
      featured_state: nonEmptyText(m.featured?.state),
      featured_timestamp: toInt(m.featured?.timestamp),
      comment_rating: toFloat(m.overall_ratings?.comment_rating),
      comment_total: toInt(m.overall_ratings?.comment_total, 0),
      review_rating: toFloat(m.overall_ratings?.review_rating),
      review_total: toInt(m.overall_ratings?.review_total, 0),
      license_id: licenseId,
      now,
    });
    if (existed) stats.modulesUpdated++;
    else stats.modulesInserted++;

    // Linked artists
    statements.deleteModuleArtists.run(id);
    const seenArtistIds = new Set();
    for (const a of (m.artist_info?.artist || [])) {
      const artistId = toInt(a.id);
      if (!artistId || seenArtistIds.has(artistId)) continue;
      seenArtistIds.add(artistId);
      statements.upsertArtist.run({
        id: artistId,
        alias: nonEmptyText(a.alias),
        updated_at: now,
      });
      statements.insertModuleArtist.run(id, artistId, nonEmptyText(a.module_data?.module_description));
      stats.artistsUpserted++;
    }

    // Guessed artists
    statements.deleteGuessedArtists.run(id);
    for (const g of (m.artist_info?.guessed_artist || [])) {
      const alias = nonEmptyText(g.alias);
      if (alias) statements.insertGuessedArtist.run(id, alias);
    }
  }

  if (taskKey) {
    statements.upsertSyncState.run({
      task_key: taskKey,
      last_completed_page: page,
      total_pages: totalPages,
      status: isDone ? 'done' : 'in_progress',
      updated_at: now,
    });
  }
});

/**
 * Persist a page of <member> records from view_favourite_lists.
 */
const persistMemberPage = db.transaction((members, taskKey, page, totalPages, isDone) => {
  const now = Math.floor(Date.now() / 1000);
  for (const m of members) {
    const id = toInt(m.id);
    if (!id) continue;
    statements.upsertMember.run({
      id,
      alias: nonEmptyText(m.alias),
      website: nonEmptyText(m.website),
      last_seen: parseModArchiveDate(m.lastseen),
      registered: parseModArchiveDate(m.registered),
      is_artist: toInt(m.isartist, 0),
      fav_count: toInt(m.favourites, 0),
      updated_at: now,
    });
    stats.membersUpserted++;
  }
  statements.upsertSyncState.run({
    task_key: taskKey,
    last_completed_page: page,
    total_pages: totalPages,
    status: isDone ? 'done' : 'in_progress',
    updated_at: now,
  });
});

/**
 * Crawl a paginated module list task cleanly from its last saved checkpoint.
 */
async function syncPaginatedModules({ taskKey, requestParams, resume = true, label }) {
  const saved = resume ? statements.getSyncState.get(taskKey) : null;
  if (saved?.status === 'done') {
    if (options.verbose) {
      console.log(chalk.dim(`  Skipping ${label} (already done, ${saved.total_pages ?? '?'} pages).`));
    }
    return;
  }

  let page = saved ? (saved.last_completed_page + 1) : 1;
  let totalPages = saved?.total_pages || null;
  stats.lastBucket = label;

  if (page > 1) {
    console.log(chalk.cyan(`▸ Resuming ${label} at page ${page}${totalPages ? `/${totalPages}` : ''}...`));
  } else {
    console.log(chalk.cyan(`▸ Syncing ${label}...`));
  }

  while (!stopRequested && canContinueQuota()) {
    if (totalPages !== null && page > totalPages) {
      statements.upsertSyncState.run({
        task_key: taskKey,
        last_completed_page: totalPages,
        total_pages: totalPages,
        status: 'done',
        updated_at: Math.floor(Date.now() / 1000),
      });
      break;
    }

    const root = await fetchApiXml({ ...requestParams, page });
    if (!root) break;

    totalPages = Math.max(1, toInt(root.totalpages, 1));
    const modules = root.module || [];
    const isDone = page >= totalPages || modules.length === 0;

    persistModulePage(modules, taskKey, page, totalPages, isDone);
    stats.pagesProcessed++;

    if (options.verbose || page === 1 || page % 10 === 0 || isDone) {
      const pct = ((page / totalPages) * 100).toFixed(1);
      console.log(
        `  ${chalk.bold(label)} page ${page}/${totalPages} (${pct}%) — ` +
        `+${modules.length} items (total db: ${db.prepare('SELECT COUNT(*) AS c FROM modules').get().c.toLocaleString()})`
      );
    }

    if (isDone) break;
    page++;
  }
}

async function syncFavouritesLists() {
  const taskKey = 'favourites:lists';
  const saved = statements.getSyncState.get(taskKey);
  if (saved?.status === 'done') {
    console.log(chalk.dim(`Skipping favourites:lists (already done, ${saved.total_pages ?? '?'} pages).`));
    return;
  }

  let page = saved ? (saved.last_completed_page + 1) : 1;
  let totalPages = saved?.total_pages || null;
  stats.lastBucket = 'favourites:lists';
  console.log(chalk.cyan(`▸ Syncing member favourite lists from page ${page}...`));

  while (!stopRequested && canContinueQuota()) {
    const root = await fetchApiXml({ request: 'view_favourite_lists', page });
    if (!root) break;

    totalPages = Math.max(1, toInt(root.totalpages, 1));
    const members = root.items?.member || [];
    const isDone = page >= totalPages || members.length === 0;
    persistMemberPage(members, taskKey, page, totalPages, isDone);
    stats.pagesProcessed++;

    if (options.verbose || page === 1 || page % 10 === 0 || isDone) {
      console.log(`  favourites page ${page}/${totalPages} (+${members.length} members)`);
    }
    if (isDone) break;
    page++;
  }
}

function formatDuration(ms) {
  const sec = Math.floor(ms / 1000);
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  const h = Math.floor(m / 60);
  if (h > 0) return `${h}h ${m % 60}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Print a status summary covering session metrics, API quota, and mirror DB state.
 */
function printSummary(bucketsPlanned) {
  const elapsedMs = Date.now() - stats.startedAt;
  const totalModules = db.prepare('SELECT COUNT(*) AS c FROM modules').get().c;
  const totalArtists = db.prepare('SELECT COUNT(*) AS c FROM artists').get().c;
  const totalGenres = db.prepare('SELECT COUNT(*) AS c FROM genres').get().c;
  const totalMembers = db.prepare('SELECT COUNT(*) AS c FROM members').get().c;
  const topFormats = db.prepare(
    'SELECT format, COUNT(*) AS count FROM modules GROUP BY format ORDER BY count DESC LIMIT 6'
  ).all();

  const plannedKeys = new Set(bucketsPlanned.map(b => `list:${b}`));
  const bucketStates = db.prepare("SELECT * FROM sync_state WHERE task_key LIKE 'list:%'")
    .all()
    .filter(r => plannedKeys.has(r.task_key));
  const doneBuckets = bucketStates.filter(r => r.status === 'done').length;
  const inProgressBucket = bucketStates.find(r => r.status === 'in_progress');
  const knownPages = bucketStates.reduce((acc, r) => acc + (r.total_pages || 0), 0);
  const completedPages = bucketStates.reduce((acc, r) => acc + (r.last_completed_page || 0), 0);

  let dbBytes = 0;
  for (const suffix of ['', '-wal', '-shm']) {
    const f = dbPath + suffix;
    if (fs.existsSync(f)) dbBytes += fs.statSync(f).size;
  }

  const statusBadge = {
    completed: chalk.green.bold('✔ COMPLETED'),
    interrupted: chalk.yellow.bold('⚠ INTERRUPTED (RESUMABLE)'),
    limit_reached: chalk.cyan.bold('▪ STOPPED (LIMIT REACHED)'),
    quota_buffer: chalk.yellow.bold('⚠ STOPPED (QUOTA BUFFER)'),
    error: chalk.red.bold('✕ STOPPED (ERROR)'),
  }[stats.outcome];

  const rps = elapsedMs > 0 ? (stats.requestsCounted / (elapsedMs / 1000)).toFixed(2) : '0.00';
  console.log('\n' + chalk.bold('================ ModArchive Mirror Summary ================'));
  console.log(`Status:          ${statusBadge}`);
  console.log(`Duration:        ${formatDuration(elapsedMs)} (${rps} req/s avg)`);
  console.log(
    `This Run:        ${stats.requestsCounted.toLocaleString()} API requests, ` +
    `${stats.pagesProcessed.toLocaleString()} pages, ` +
    `+${stats.modulesInserted.toLocaleString()} new / ${stats.modulesUpdated.toLocaleString()} updated modules` +
    (stats.retries ? `, ${stats.retries} retries` : '')
  );

  const quota = stats.quotaEnd || stats.quotaStart;
  if (quota) {
    const used = stats.quotaEnd ? quota.current : (quota.current + stats.requestsCounted);
    const remaining = Math.max(0, quota.max - used);
    console.log(
      `API Quota:       ${used.toLocaleString()} / ${quota.max.toLocaleString()} used this month ` +
      `(${chalk.bold(remaining.toLocaleString())} remaining)`
    );
  }

  console.log(
    `Mirror DB:       ${chalk.cyan(path.relative(ROOT_DIR, dbPath))} (${formatBytes(dbBytes)})`
  );
  console.log(
    `Totals in DB:    ${chalk.bold(totalModules.toLocaleString())} modules, ` +
    `${totalArtists.toLocaleString()} artists, ` +
    `${totalGenres.toLocaleString()} genres` +
    (totalMembers > 0 ? `, ${totalMembers.toLocaleString()} members` : '')
  );

  if (topFormats.length > 0) {
    console.log(
      `Top Formats:     ${topFormats.map(f => `${f.format}:${f.count.toLocaleString()}`).join('  ')}`
    );
  }

  if (options.mode === 'full') {
    const targetBuckets = bucketsPlanned.length;
    const pctText = knownPages > 0 ? ` (${completedPages.toLocaleString()}/${knownPages.toLocaleString()} known pages)` : '';
    console.log(`Crawl Progress:  ${doneBuckets} / ${targetBuckets} buckets done${pctText}`);
    if (inProgressBucket) {
      const bName = inProgressBucket.task_key.replace(/^list:/, '');
      console.log(
        `Next Checkpoint: bucket ${chalk.bold(bName)} page ${inProgressBucket.last_completed_page + 1}` +
        (inProgressBucket.total_pages ? `/${inProgressBucket.total_pages}` : '')
      );
    }
  }

  if (stats.outcome !== 'completed') {
    console.log(chalk.cyan('\n▸ To resume later from the exact checkpoint, run:'));
    console.log(`  node scripts/mirror-modarchive.js --mode ${options.mode}${options.buckets ? ` --buckets ${options.buckets}` : ''}`);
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
  const buckets = options.buckets
    ? options.buckets.split(',').map(s => s.trim()).filter(Boolean)
    : ALL_BUCKETS;

  const throttleParts = [`delay ${delayMs}ms`];
  if (maxRate > 0) throttleParts.push(`max ${maxRate} req/s`);
  if (jitterMs > 0) throttleParts.push(`jitter 0..${jitterMs}ms`);
  console.log(chalk.cyan(`▸ Throttle:  ${throttleParts.join(', ')}`));

  let finishedCleanly = false;
  try {
    stats.quotaStart = await fetchQuota();
    if (stats.quotaStart) {
      console.log(
        chalk.cyan(`▸ API Quota: ${stats.quotaStart.current.toLocaleString()} / ${stats.quotaStart.max.toLocaleString()} used `) +
        chalk.dim(`(${stats.quotaStart.remaining.toLocaleString()} remaining, buffer ${quotaBuffer})`)
      );
    }

    if (!canContinueQuota()) {
      console.log(chalk.yellow('⚠ Quota buffer or request limit already reached before starting.'));
      finishedCleanly = true;
      return;
    }

    if (options.mode === 'genres') {
      await syncGenres();
    } else if (options.mode === 'incremental') {
      const existingGenres = db.prepare('SELECT COUNT(*) AS c FROM genres').get().c;
      if (existingGenres === 0) await syncGenres();
      await syncPaginatedModules({
        taskKey: 'incremental:new_additions',
        requestParams: { request: 'search', type: 'new_additions', query: 'DUMMY' },
        resume: false,
        label: 'new_additions',
      });
    } else if (options.mode === 'favourites') {
      await syncFavouritesLists();
    } else if (options.mode === 'full') {
      const existingGenres = db.prepare('SELECT COUNT(*) AS c FROM genres').get().c;
      if (existingGenres === 0) {
        await syncGenres();
      }
      for (const bucket of buckets) {
        if (stopRequested || !canContinueQuota()) break;
        await syncPaginatedModules({
          taskKey: `list:${bucket}`,
          requestParams: { request: 'view_by_list', query: bucket },
          resume: true,
          label: `list:${bucket}`,
        });
      }
    }

    if (stopRequested) {
      stats.outcome = 'interrupted';
    }
    finishedCleanly = true;
  } finally {
    if (!finishedCleanly) {
      stats.outcome = stopRequested ? 'interrupted' : 'error';
    }
    if (!stopRequested) {
      stats.quotaEnd = await fetchQuota();
    }
    printSummary(buckets);
    closeDb();
  }
}

main();
