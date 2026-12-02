const fs = require('fs');
const https = require('https');
const path = require('path');
const readline = require('readline');
const axios = require('axios');
const chalk = require('chalk');
const { encodePath } = require('../server/sources');

const DEFAULT_MODLAND_TAR_PATH = '/Users/montag/Downloads/ftp.modland.com/2014.06.ftp.modland.com.tar.txt';
const TAR_MODULES_PREFIX = 'ftp.modland.com/pub/modules/';
const TAR_LINE_RE = /^([drwxstSTlbc-]{10})\s+\S+\s+(\d+)\s+(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})\s+(.*)$/;

const MONTHS = {
  Jan: '01',
  Feb: '02',
  Mar: '03',
  Apr: '04',
  May: '05',
  Jun: '06',
  Jul: '07',
  Aug: '08',
  Sep: '09',
  Oct: '10',
  Nov: '11',
  Dec: '12',
};

const NGINX_DATE_RE = /^(\d{4})-([A-Za-z]{3})-(\d{2})\s+(\d{2}):(\d{2})$/;
const NGINX_ROW_RE = /<tr[^>]*>\s*<td[^>]*class="link"[^>]*>\s*<a\s+href="([^"]+)"[^>]*>[\s\S]*?<\/a>\s*<\/td>\s*<td[^>]*class="size"[^>]*>([^<]*)<\/td>\s*<td[^>]*class="date"[^>]*>([^<]*)<\/td>\s*<\/tr>/gi;

function ensureModlandMtimeColumn(mlDb) {
  const cols = new Set(mlDb.prepare('PRAGMA table_info(modules)').all().map((c) => c.name));
  if (!cols.has('mtime')) {
    mlDb.exec('ALTER TABLE modules ADD COLUMN mtime TEXT');
  }
}

function parseTarLine(line) {
  const match = TAR_LINE_RE.exec(line);
  if (!match) return null;
  const [, perms, sizeStr, date, time, fullPath] = match;
  return {
    isDir: perms.startsWith('d'),
    size: Number(sizeStr),
    mtime: `${date}T${time}:00.000Z`,
    fullPath,
  };
}

function normalizeFormatFilename(formatName, filename) {
  const lower = filename.toLowerCase();
  if (formatName === 'Fasttracker' && lower.endsWith('.ft')) {
    return `${lower.slice(0, -3)}.mod`;
  }
  return lower;
}

async function parseTarMtimes(tarPath) {
  const exact = new Map();
  const byFormatNameSize = new Map();

  const rl = readline.createInterface({
    input: fs.createReadStream(tarPath),
    crlfDelay: Infinity,
  });

  for await (const line of rl) {
    const entry = parseTarLine(line);
    if (!entry || entry.isDir) continue;
    if (!entry.fullPath.startsWith(TAR_MODULES_PREFIX)) continue;

    const relPath = entry.fullPath.slice(TAR_MODULES_PREFIX.length);
    exact.set(relPath, { size: entry.size, mtime: entry.mtime });

    const slashIdx = relPath.indexOf('/');
    if (slashIdx === -1) continue;
    const formatName = relPath.slice(0, slashIdx);
    const filename = path.posix.basename(relPath);
    const key = `${formatName}\x00${normalizeFormatFilename(formatName, filename)}\x00${entry.size}`;

    if (!byFormatNameSize.has(key)) {
      byFormatNameSize.set(key, entry.mtime);
    } else if (byFormatNameSize.get(key) !== entry.mtime) {
      byFormatNameSize.set(key, null);
    }
  }

  return { exact, byFormatNameSize };
}

function parseNginxDate(rawDate) {
  if (!rawDate) return null;
  const match = NGINX_DATE_RE.exec(rawDate.trim());
  if (!match) return null;
  const [, year, monStr, day, hour, min] = match;
  const month = MONTHS[monStr];
  if (!month) return null;
  return `${year}-${month}-${day}T${hour}:${min}:00.000Z`;
}

function parseNginxDirectoryHtml(html) {
  const files = new Map();
  NGINX_ROW_RE.lastIndex = 0;

  let match;
  while ((match = NGINX_ROW_RE.exec(html)) !== null) {
    const [, rawHref, rawSize, rawDate] = match;
    if (!rawHref || rawHref.endsWith('/') || rawHref === '../' || rawSize.trim() === '-') {
      continue;
    }

    const mtime = parseNginxDate(rawDate);
    if (!mtime) continue;

    let filename;
    try {
      filename = decodeURIComponent(rawHref);
    } catch {
      filename = rawHref;
    }
    files.set(filename, mtime);
  }

  return files;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithRetry(client, url, maxRetries = 3) {
  let attempt = 0;
  while (true) {
    try {
      const res = await client.get(url, { responseType: 'text' });
      return res.data;
    } catch (err) {
      const status = err.response?.status;
      const retryable = !status || status === 429 || status >= 500;
      if (!retryable || attempt >= maxRetries) {
        throw err;
      }
      const backoffMs = 1000 * Math.pow(2, attempt);
      attempt++;
      await sleep(backoffMs);
    }
  }
}

async function scrapeModlandDirectoryMtimes(mlDb, dirs, opts = {}) {
  const {
    mirrorBase = 'https://modland.com',
    concurrency = 3,
    delayMs = 500,
    scrapeLimit = 0,
    verbose = false,
  } = opts;

  const targetDirs = scrapeLimit > 0 ? dirs.slice(0, scrapeLimit) : dirs;
  const totalDirs = targetDirs.length;
  if (totalDirs === 0) {
    return { dirsScraped: 0, dirsFailed: 0, tracksUpdated: 0, interrupted: false };
  }

  const base = mirrorBase.replace(/\/+$/, '');
  const client = axios.create({
    httpsAgent: new https.Agent({ keepAlive: true, maxSockets: concurrency }),
    timeout: 20000,
    headers: { 'User-Agent': 'chip-player-js/1.0 (modland mtime indexer)' },
  });

  const updateMtimeStmt = mlDb.prepare('UPDATE modules SET mtime = ? WHERE path = ?');
  const flushBatch = mlDb.transaction((pairs) => {
    let updated = 0;
    for (const [relPath, mtime] of pairs) {
      updated += updateMtimeStmt.run(mtime, relPath).changes;
    }
    return updated;
  });

  let stopRequested = false;
  const onSignal = (sig) => {
    if (!stopRequested) {
      stopRequested = true;
      console.log(chalk.yellow(`\n• Received ${sig}. Finishing in-flight requests and flushing cache...`));
    }
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  let nextIdx = 0;
  let dirsScraped = 0;
  let dirsFailed = 0;
  let tracksUpdated = 0;
  let pendingUpdates = [];
  const startTime = Date.now();

  const flushPending = () => {
    if (pendingUpdates.length === 0) return;
    tracksUpdated += flushBatch(pendingUpdates);
    pendingUpdates = [];
  };

  const logProgress = () => {
    const done = dirsScraped + dirsFailed;
    const elapsedSec = Math.max(0.001, (Date.now() - startTime) / 1000);
    const rate = done / elapsedSec;
    const etaSec = rate > 0 ? Math.round((totalDirs - done) / rate) : 0;
    const etaMin = Math.floor(etaSec / 60);
    const etaRemSec = etaSec % 60;
    process.stdout.write(
      `\r  Scraping modland.com dirs: ${done.toLocaleString()}/${totalDirs.toLocaleString()} ` +
      `(tracks=${tracksUpdated.toLocaleString()}, failed=${dirsFailed}, ${rate.toFixed(1)} dir/s, ETA ${etaMin}m${String(etaRemSec).padStart(2, '0')}s)   `
    );
  };

  async function worker() {
    while (!stopRequested) {
      const idx = nextIdx++;
      if (idx >= totalDirs) break;

      const dir = targetDirs[idx];
      const url = `${base}/pub/modules/${encodePath(dir)}/`;
      try {
        const html = await fetchWithRetry(client, url);
        const fileMtimes = parseNginxDirectoryHtml(html);
        for (const [filename, mtime] of fileMtimes) {
          pendingUpdates.push([`${dir}/${filename}`, mtime]);
        }
        dirsScraped++;
      } catch (err) {
        dirsFailed++;
        if (verbose) {
          const status = err.response?.status || err.code || err.message;
          console.log(chalk.yellow(`\n  [WARN] Failed to scrape ${dir}: ${status}`));
        }
      }

      if (pendingUpdates.length >= 250 || (dirsScraped + dirsFailed) % 25 === 0) {
        flushPending();
      }
      logProgress();

      if (delayMs > 0 && !stopRequested) {
        await sleep(delayMs);
      }
    }
  }

  try {
    const workerCount = Math.min(Math.max(1, concurrency), totalDirs);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    flushPending();
    process.stdout.write('\n');
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }

  return {
    dirsScraped,
    dirsFailed,
    tracksUpdated,
    interrupted: stopRequested,
  };
}

async function hydrateModlandMtimes(mlDb, modules, opts = {}) {
  const {
    tarPath = DEFAULT_MODLAND_TAR_PATH,
    scrapeMtimes = false,
    scrapeConcurrency = 3,
    scrapeDelayMs = 500,
    scrapeLimit = 0,
    dryrun = false,
    verbose = false,
  } = opts;

  let cachedCount = 0;
  const needMtime = [];
  for (const mod of modules) {
    if (mod.mtime) {
      cachedCount++;
    } else {
      needMtime.push(mod);
    }
  }

  let tarExactCount = 0;
  let tarMovedCount = 0;
  let tarUsed = false;

  if (needMtime.length > 0 && tarPath && fs.existsSync(tarPath)) {
    tarUsed = true;
    const tTar = Date.now();
    const { exact, byFormatNameSize } = await parseTarMtimes(tarPath);
    const tarUpdates = [];

    for (const mod of needMtime) {
      const exactHit = exact.get(mod.path);
      if (exactHit) {
        mod.mtime = exactHit.mtime;
        tarExactCount++;
        tarUpdates.push([exactHit.mtime, mod.id]);
        continue;
      }

      const key = `${mod.format_name}\x00${mod.filename.toLowerCase()}\x00${mod.bytes}`;
      const movedMtime = byFormatNameSize.get(key);
      if (movedMtime) {
        mod.mtime = movedMtime;
        tarMovedCount++;
        tarUpdates.push([movedMtime, mod.id]);
      }
    }

    if (!dryrun && tarUpdates.length > 0) {
      const updateStmt = mlDb.prepare('UPDATE modules SET mtime = ? WHERE id = ?');
      const writeTx = mlDb.transaction((rows) => {
        for (const [mtime, id] of rows) {
          updateStmt.run(mtime, id);
        }
      });
      writeTx(tarUpdates);
    }

    if (verbose) {
      console.log(chalk.cyan(
        `• Tar mtime pass (${path.basename(tarPath)}): exact=${tarExactCount.toLocaleString()}, moved/renamed=${tarMovedCount.toLocaleString()} in ${((Date.now() - tTar) / 1000).toFixed(2)}s`
      ));
    }
  }

  const stillMissing = modules.filter((m) => !m.mtime);
  const missingDirs = Array.from(new Set(stillMissing.map((m) => path.posix.dirname(m.path)))).sort();

  let scrapeResult = { dirsScraped: 0, dirsFailed: 0, tracksUpdated: 0, interrupted: false };
  if (scrapeMtimes && !dryrun && missingDirs.length > 0) {
    console.log(chalk.cyan(
      `• Scraping modland.com HTML listings for ${missingDirs.length.toLocaleString()} directories ` +
      `(concurrency=${scrapeConcurrency}, delay=${scrapeDelayMs}ms)...`
    ));
    scrapeResult = await scrapeModlandDirectoryMtimes(mlDb, missingDirs, {
      concurrency: scrapeConcurrency,
      delayMs: scrapeDelayMs,
      scrapeLimit,
      verbose,
    });

    const getMtimeStmt = mlDb.prepare('SELECT mtime FROM modules WHERE id = ?');
    for (const mod of stillMissing) {
      const row = getMtimeStmt.get(mod.id);
      if (row && row.mtime) {
        mod.mtime = row.mtime;
      }
    }
  }

  const remainingMissing = modules.filter((m) => !m.mtime);
  const remainingMissingDirs = new Set(remainingMissing.map((m) => path.posix.dirname(m.path))).size;

  return {
    total: modules.length,
    cachedCount,
    tarUsed,
    tarExactCount,
    tarMovedCount,
    dirsScraped: scrapeResult.dirsScraped,
    dirsFailed: scrapeResult.dirsFailed,
    scrapedTracks: scrapeResult.tracksUpdated,
    interrupted: scrapeResult.interrupted,
    remainingMissing: remainingMissing.length,
    remainingMissingDirs,
  };
}

module.exports = {
  DEFAULT_MODLAND_TAR_PATH,
  ensureModlandMtimeColumn,
  parseTarLine,
  normalizeFormatFilename,
  parseTarMtimes,
  parseNginxDate,
  parseNginxDirectoryHtml,
  scrapeModlandDirectoryMtimes,
  hydrateModlandMtimes,
};
