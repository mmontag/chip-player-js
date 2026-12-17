const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { Command } = require('commander');
const chalk = require('chalk');
const { toArabic } = require('roman-numerals');
const { FORMATS } = require('../src/config/index');
const { SOURCES, EXTERNAL_ROOT_DIRS, ensureSourceSchema, songIdFromMd5 } = require('../server/sources');
const { parseMetadata } = require('./metadata-parsers');


const program = new Command();

program
  .name('build-music-db')
  .description('Builds Chip Player music database.')
  .option('-l, --limit <number>', 'Max number of files to process', 0)
  .option('-d, --dryrun', 'Dry run, do not write to database', false)
  .option('-v, --verbose', 'Verbose output', false)
  .option('-f, --force', 'Force re-process (overwrite existing entries)', false)
  .option('--filter <path>', 'Scan only a specific subdirectory (relative to catalog root)', '')
  .option('-r, --reset-db', 'Delete and recreate the database table', false)
  .option('-n, --no-skip-unmodified', 'Force reprocessing of unmodified files (checks mtime)')
  .option('--import-hvsc', 'Import HVSC catalog tables (hvsc_files, sid_release_map)', false)
  .option('--hvsc-only', 'Only import HVSC tables and exit without scanning music files', false)
  .parse(process.argv);

const options = program.opts();
const limit = parseInt(options.limit);

// Config
const CATALOG_DIR = path.resolve(__dirname, '../catalog');
const DB_PATH = path.resolve(__dirname, '../server/catalog.db');
const VALID_EXTENSIONS = new Set(FORMATS.map(f => '.'+f));

// Regex
const ROMAN_NUMERAL_NINE_REGEX = /\bix\b/i;
const ROMAN_NUMERAL_REGEX = /\b([IVXLC]+|[ivxlc]+)([-.,) ]|$)/;
const FRONT_ART_REGEX = /(front|cover)/i;
const IMAGE_EXT_REGEX = /\.(gif|png|jpg|jpeg|webp)$/i;
const TEXT_EXT_REGEX = /\.(text|txt|doc)$/i;
const SF2_REGEX = /SF2=([^\x00-\x1F]+?\.sf2)/i;

const NUMERIC_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function tableExists(database, tableName) {
  try {
    const row = database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName);
    return Boolean(row);
  } catch (e) {
    return false;
  }
}

// Initialize DB
const dbExists = fs.existsSync(DB_PATH);
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');

process.on('SIGINT', () => {
  console.log(chalk.yellow('\n\nScript interrupted! Closing database...'));
  try {
    db.close();
  } catch (err) {
    // ignore
  }
  process.exit(0);
});

// Get initial count (local source only)
let initialCount = 0;
try {
  const row = db.prepare('SELECT COUNT(*) as count FROM music WHERE source_id = ?').get(SOURCES.LOCAL);
  initialCount = row ? row.count : 0;
} catch (e) {
  // Table might not exist yet
}

if (options.resetDb) {
  if (options.verbose) console.log(chalk.yellow('Resetting database tables...'));
  db.exec(`
    DROP TABLE IF EXISTS music;
    DROP TABLE IF EXISTS directories;
    DROP TABLE IF EXISTS images;
    DROP TABLE IF EXISTS texts;
    DROP TABLE IF EXISTS music_fts;
    DROP TABLE IF EXISTS sources;
    DROP TABLE IF EXISTS hvsc_files;
    DROP TABLE IF EXISTS sid_release_map;
  `);
}

// 1. Create Tables
db.exec(`
  CREATE TABLE IF NOT EXISTS images (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    path TEXT UNIQUE
  );

  CREATE TABLE IF NOT EXISTS texts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    hash TEXT UNIQUE,
    content TEXT
  );

  CREATE TABLE IF NOT EXISTS directories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    parent_id INTEGER,
    name TEXT,
    path TEXT UNIQUE,            -- Full relative path for API lookup
    image_id INTEGER,            -- Resolved image for this folder
    text_ids TEXT,               -- JSON array of text IDs
    sort_order INTEGER DEFAULT 0,
    count INTEGER DEFAULT 0,     -- Recursive count of music files
    total_size INTEGER DEFAULT 0,-- Recursive size in bytes
    mtime TEXT,                  -- Directory modification time
    FOREIGN KEY(parent_id) REFERENCES directories(id),
    FOREIGN KEY(image_id) REFERENCES images(id)
  );

  CREATE TABLE IF NOT EXISTS music (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    directory_id INTEGER,
    filename TEXT,
    path TEXT UNIQUE,            -- Full relative path
    extension TEXT,
    song_id TEXT,                -- Truncated MD5 hash
    old_song_id TEXT,            -- Legacy truncated SHA-256 hash (temporary fallback)
    title TEXT,
    artist TEXT,
    contributor TEXT,            -- Sequencer / Ripper / Transcriber
    game TEXT,
    system TEXT,
    copyright TEXT,
    file_size INTEGER,
    mtime TEXT,
    raw_meta TEXT,
    image_id INTEGER,            -- Resolved image for this file
    text_ids TEXT,               -- JSON array of text IDs
    soundfont TEXT,              -- Relative path to soundfont
    md5 TEXT,                    -- MD5 hash of file contents
    sort_order INTEGER DEFAULT 0,
    source_id INTEGER NOT NULL DEFAULT 0,
    external_id INTEGER,
    FOREIGN KEY(directory_id) REFERENCES directories(id),
    FOREIGN KEY(image_id) REFERENCES images(id)
  );
  
  -- FTS Virtual Table
  CREATE VIRTUAL TABLE IF NOT EXISTS music_fts USING fts5(
    title, artist, game, system, filename, path, 
    content='music', content_rowid='id', 
    prefix='1 2 3'
  );
  
  -- Triggers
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

  CREATE INDEX IF NOT EXISTS idx_directories_parent ON directories(parent_id);
  CREATE INDEX IF NOT EXISTS idx_music_directory ON music(directory_id);
  CREATE INDEX IF NOT EXISTS idx_music_sort ON music(sort_order);
  CREATE INDEX IF NOT EXISTS idx_music_songid ON music(song_id);
  CREATE INDEX IF NOT EXISTS idx_music_md5 ON music(md5);
  CREATE INDEX IF NOT EXISTS idx_directories_sort ON directories(sort_order);
`);

ensureSourceSchema(db);

// Migration: Ensure contributor column exists in existing database
const existingMusicCols = db.pragma('table_info(music)').map(c => c.name);
if (existingMusicCols.length > 0 && !existingMusicCols.includes('contributor')) {
  console.log(chalk.yellow('Migrating catalog.db: Adding "contributor" column to music table...'));
  db.exec('ALTER TABLE music ADD COLUMN contributor TEXT');
}

function importHvscCatalog(targetDb, opts = {}) {
  const hvscSqlPath = path.resolve(__dirname, 'hvsc_files_sqlite.sql');
  const sidMapSqlPath = path.resolve(__dirname, 'sid_release_map_sqlite.sql');

  if (!fs.existsSync(hvscSqlPath) || !fs.existsSync(sidMapSqlPath)) {
    console.warn(chalk.yellow('HVSC SQL dump files not found in scripts directory; skipping HVSC import.'));
    return;
  }

  console.log(chalk.cyan('Importing HVSC catalog tables (hvsc_files, sid_release_map)...'));

  // Drop existing tables before re-importing
  targetDb.exec(`
    DROP TABLE IF EXISTS hvsc_files;
    DROP TABLE IF EXISTS sid_release_map;
  `);

  // 1. Import hvsc_files
  let hvscSql = fs.readFileSync(hvscSqlPath, 'utf8');
  hvscSql = hvscSql.replace(/^PRAGMA\s+[^;]+;\s*/gmi, '');
  hvscSql = hvscSql.replace(/,[\s\t]*ADD\s+PRIMARY\s+KEY[\s\S]*?END TRANSACTION;/i, 'END TRANSACTION;');
  targetDb.exec(hvscSql);

  // 2. Ensure hvsc_files indexes exist
  targetDb.exec(`
    CREATE INDEX IF NOT EXISTS hvsc_files_fullname_index ON hvsc_files (fullname);
    CREATE INDEX IF NOT EXISTS hvsc_files_hash_index ON hvsc_files (hash);
  `);

  // 3. Import sid_release_map
  let sidMapSql = fs.readFileSync(sidMapSqlPath, 'utf8');
  sidMapSql = sidMapSql.replace(/^PRAGMA\s+[^;]+;\s*/gmi, '');
  targetDb.exec(sidMapSql);

  // Restore WAL mode in case imported pragmas altered journal mode
  targetDb.pragma('journal_mode = WAL');

  const hvscCount = targetDb.prepare('SELECT COUNT(*) as count FROM hvsc_files').get()?.count || 0;
  const sidMapCount = targetDb.prepare('SELECT COUNT(*) as count FROM sid_release_map').get()?.count || 0;
  console.log(chalk.green(`✔ HVSC catalog imported (${hvscCount.toLocaleString()} files, ${sidMapCount.toLocaleString()} release mappings).`));
}

const shouldImportHvsc = options.importHvsc || options.hvscOnly || options.resetDb || !dbExists || !tableExists(db, 'hvsc_files');
if (shouldImportHvsc) {
  if (options.dryrun) {
    console.log(chalk.cyan('Dry run mode: Skipping HVSC catalog import.'));
  } else {
    importHvscCatalog(db, options);
  }
}

if (options.hvscOnly) {
  console.log(chalk.green('Done. Checkpointing WAL...'));
  db.pragma('wal_checkpoint(TRUNCATE)');
  db.close();
  process.exit(0);
}

// Statements
const insertMusicStmt = db.prepare(`
    INSERT OR REPLACE INTO music (
      directory_id, filename, path, extension, song_id, old_song_id, title, artist, contributor, game, system, 
      copyright, file_size, mtime, raw_meta, image_id, text_ids, soundfont, md5, sort_order, source_id, external_id
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

const insertDirStmt = db.prepare(`
    INSERT INTO directories (parent_id, name, path, image_id, text_ids, sort_order, count, total_size, mtime)
    VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?)
    ON CONFLICT(path) DO UPDATE SET
      parent_id = COALESCE(excluded.parent_id, directories.parent_id),
      name = excluded.name,
      image_id = excluded.image_id,
      text_ids = excluded.text_ids,
      sort_order = excluded.sort_order,
      mtime = excluded.mtime
`);

const findDirIdStmt = db.prepare('SELECT id FROM directories WHERE path = ?');

const updateDirStatsStmt = db.prepare('UPDATE directories SET count = ?, total_size = ? WHERE id = ?');
const updateDirSortOrderStmt = db.prepare('UPDATE directories SET sort_order = ? WHERE id = ?');
const getChildDirsStmt = db.prepare('SELECT id, name FROM directories WHERE parent_id = ?');
const getChildDirsStatsStmt = db.prepare(`
    SELECT COALESCE(SUM(count), 0) as count, COALESCE(SUM(total_size), 0) as size
    FROM directories
    WHERE parent_id = ?
`);
const getDirectFilesStatsStmt = db.prepare(`
    SELECT COUNT(*) as count, COALESCE(SUM(file_size), 0) as size
    FROM music
    WHERE directory_id = ?
`);

const findImageStmt = db.prepare('SELECT id FROM images WHERE path = ?');
const insertImageStmt = db.prepare('INSERT INTO images (path) VALUES (?)');

const findTextStmt = db.prepare('SELECT id FROM texts WHERE hash = ?');
const insertTextStmt = db.prepare('INSERT INTO texts (hash, content) VALUES (?, ?)');

const updateSortOrderStmt = db.prepare('UPDATE music SET sort_order = ? WHERE path = ?');

function findMatchingPrefix(rootDir, relativeFilter) {
  const exactPath = path.join(rootDir, relativeFilter);
  if (fs.existsSync(exactPath)) {
    return [relativeFilter];
  }

  const parts = relativeFilter.split(/[/\\]+/).filter(Boolean);
  let currentDirs = [''];

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const isLast = (i === parts.length - 1);
    const nextDirs = [];

    for (const cur of currentDirs) {
      const dirPath = path.join(rootDir, cur);
      try {
        const entries = fs.readdirSync(dirPath, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.name.startsWith('.')) continue;
          if (entry.name === 'node_modules') continue;

          if (isLast) {
            if (entry.name.startsWith(part)) {
              nextDirs.push(path.join(cur, entry.name));
            }
          } else {
            if (entry.isDirectory() && (entry.name === part || entry.name.startsWith(part))) {
              nextDirs.push(path.join(cur, entry.name));
            }
          }
        }
      } catch (e) {
        // Ignore unreadable directories
      }
    }
    currentDirs = nextDirs;
    if (currentDirs.length === 0) break;
  }

  return currentDirs;
}

// Calculate scan root
const scanRelativeBase = options.filter ? options.filter.replace(/^[/\\]+/, '').replace(/[/\\]+$/, '').split(/[/\\]+/).join(path.sep) : '';
const scanTarget = scanRelativeBase ? path.join(CATALOG_DIR, scanRelativeBase) : CATALOG_DIR;

let matchingPrefixes = [];
if (scanRelativeBase) {
  if (fs.existsSync(scanTarget)) {
    matchingPrefixes = [scanRelativeBase];
  } else {
    matchingPrefixes = findMatchingPrefix(CATALOG_DIR, scanRelativeBase);
    if (matchingPrefixes.length === 0) {
      console.error(chalk.red(`Error: Scan path does not exist: ${scanTarget}`));
      process.exit(1);
    }
  }
}

if (scanRelativeBase && matchingPrefixes.length > 0 && !fs.existsSync(scanTarget)) {
  console.log(chalk.green(`Scanning catalog matching prefix "${scanRelativeBase}" (${matchingPrefixes.length} match${matchingPrefixes.length === 1 ? '' : 'es'})...`));
} else {
  console.log(chalk.green(`Scanning ${scanTarget}...`));
}
if (options.dryrun) console.log(chalk.cyan('Dry run mode: Database will not be modified.'));

// Pre-fetch existing local files for incremental update and stats
const existingFiles = new Map();
if (!options.resetDb) {
  if (options.verbose) console.log(chalk.cyan('Loading existing local file cache...'));
  try {
    const rows = db.prepare('SELECT path, mtime, sort_order FROM music WHERE source_id = ?').all(SOURCES.LOCAL);
    for (const row of rows) {
      const topDir = row.path.split('/')[0];
      if (EXTERNAL_ROOT_DIRS.has(topDir)) continue;
      existingFiles.set(row.path, { mtime: row.mtime, sort_order: row.sort_order });
    }
    if (options.verbose) console.log(chalk.cyan(`Loaded ${existingFiles.size} existing local entries.`));
  } catch (err) {
    // ignore
  }
}

let count = 0;
let processed = 0;
let skipped = 0;
let addedCount = 0;
let modifiedCount = 0;
const processedSamples = [];
const seenPaths = new Set();

// --- Helper Functions ---

function replaceRomanWithArabic(str) {
  try {
    return str.replace(ROMAN_NUMERAL_REGEX, (_, match) => String(toArabic(match)).padStart(4, '0'));
  } catch (e) {
    return str;
  }
}

function detectSystemFromPath(p) {
  const parts = p.split(path.sep);
  if (parts.length > 0) return parts[0];
  return 'Unknown';
}

function getSidecarFiles(dirPath) {
  try {
    return fs.readdirSync(dirPath, { withFileTypes: true });
  } catch (e) {
    return [];
  }
}

function findArt(entries, dirPath) {
  // Prioritize "front" images
  const frontImg = entries.find(e => e.isFile() && FRONT_ART_REGEX.test(e.name) && IMAGE_EXT_REGEX.test(e.name));
  if (frontImg) {
    return path.join(dirPath, frontImg.name);
  }

  // Fallback to any image
  const img = entries.find(e => e.isFile() && IMAGE_EXT_REGEX.test(e.name));
  return img ? path.join(dirPath, img.name) : null;
}

function findTextInEntries(entries, fullPath) {
  return entries
    .filter(e => e.isFile() && TEXT_EXT_REGEX.test(e.name))
    .map(e => path.join(fullPath, e.name));
}

function findSpecificSidecar(entries, baseName, extensions) {
  const regex = new RegExp(`^${escapeRegExp(baseName)}\\.(${extensions.join('|')})$`, 'i');
  const match = entries.find(e => e.isFile() && regex.test(e.name));
  return match ? match.name : null;
}

function resolveDirDefaultSoundfont(fullPath, relativePath, dirEntries) {
  const sf2Entries = dirEntries
    .filter(e => e.isFile() && e.name.toLowerCase().endsWith('.sf2'))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  if (sf2Entries.length === 0) return null;

  const midiEntries = dirEntries.filter(e => {
    if (!e.isFile()) return false;
    const ext = path.extname(e.name).toLowerCase();
    return ext === '.mid' || ext === '.midi';
  });
  if (midiEntries.length === 0) return null;

  // 1. Prefer explicit folder-name match (<parentDirName>.sf2) or default.sf2
  const dirName = path.basename(fullPath).toLowerCase();
  const explicitMatch =
    sf2Entries.find(e => path.basename(e.name, path.extname(e.name)).toLowerCase() === dirName) ||
    sf2Entries.find(e => e.name.toLowerCase() === 'default.sf2');
  if (explicitMatch) {
    return path.join(relativePath, explicitMatch.name);
  }

  // 2. Check if any .sf2 in this directory is claimed by a specific track
  //    (matching a MIDI basename or explicitly referenced by an SF2= header tag).
  const midiBaseNames = new Set(
    midiEntries.map(e => path.basename(e.name, path.extname(e.name)).toLowerCase())
  );
  const referencedSf2s = new Set();
  const headerBuf = Buffer.alloc(1024);
  for (const midiEntry of midiEntries) {
    const fd = fs.openSync(path.join(fullPath, midiEntry.name), 'r');
    const bytesRead = fs.readSync(fd, headerBuf, 0, 1024, 0);
    fs.closeSync(fd);
    const header = headerBuf.subarray(0, bytesRead).toString('utf8');
    const match = header.match(SF2_REGEX);
    if (match && match[1]) {
      referencedSf2s.add(match[1].toLowerCase());
    }
  }

  const hasClaimedSf2 = sf2Entries.some(e => {
    const lowerName = e.name.toLowerCase();
    const lowerBase = path.basename(e.name, path.extname(e.name)).toLowerCase();
    return midiBaseNames.has(lowerBase) || referencedSf2s.has(lowerName);
  });

  // If the folder contains track-specific SoundFonts (and no explicit folder default),
  // do not apply an unrelated .sf2 to untagged MIDIs.
  if (hasClaimedSf2) return null;

  return path.join(relativePath, sf2Entries[0].name);
}

function escapeRegExp(string) {
  return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// --- DB Helpers ---

function getImageId(imagePath) {
  if (!imagePath) return null;
  const existing = findImageStmt.get(imagePath);
  if (existing) return existing.id;
  const result = insertImageStmt.run(imagePath);
  return result.lastInsertRowid;
}

function getTextId(content) {
  if (!content) return null;
  const hash = crypto.createHash('sha256').update(content).digest('hex');
  const existing = findTextStmt.get(hash);
  if (existing) return existing.id;
  const result = insertTextStmt.run(hash, content);
  return result.lastInsertRowid;
}

// --- Main Recursive Walker ---

async function processDirectory(fullPath, relativePath, parentId = null, parentState = {}) {
  if (limit > 0 && processed >= limit) return { count: 0, size: 0 };

  const entries = getSidecarFiles(fullPath);
  
  // 1. Resolve Directory-Level Metadata (Inheritance)
  let currentImagePath = findArt(entries, relativePath); 
  if (!currentImagePath) currentImagePath = parentState.inheritedImagePath || null;
  
  const currentImageId = !options.dryrun ? getImageId(currentImagePath) : null;

  // Text Inheritance
  let currentTextIds = [];
  const textFiles = findTextInEntries(entries, fullPath);
  
  if (textFiles.length > 0) {
    for (const tf of textFiles) {
      try {
        const content = fs.readFileSync(tf, 'utf8');
        if (!options.dryrun) {
          const id = getTextId(content);
          if (id) currentTextIds.push(id);
        }
      } catch (e) { console.warn(`Failed to read text: ${tf}`); }
    }
  } else {
    currentTextIds = parentState.inheritedTextIds || [];
  }

  // 2. Identify Children for Sorting
  const allChildren = [];
  for (const entry of entries) {
    const entryFullPath = path.join(fullPath, entry.name);
    const entryRelativePath = path.join(relativePath, entry.name);

    if (entry.isDirectory()) {
      // External archive roots (and their synced local overlays) are managed by import-external.js.
      if (relativePath === '' && EXTERNAL_ROOT_DIRS.has(entry.name)) continue;
      allChildren.push({ type: 'dir', name: entry.name, fullPath: entryFullPath, relativePath: entryRelativePath });
    } else {
      const ext = path.extname(entry.name).toLowerCase();
      if (VALID_EXTENSIONS.has(ext)) {
        allChildren.push({ type: 'file', name: entry.name, fullPath: entryFullPath, relativePath: entryRelativePath, ext });
      }
    }
  }

  // 3. Calculate Sort Order
  const arabicMap = {};
  const needsRomanNumeralSort = allChildren.some(item => item.name.match(ROMAN_NUMERAL_NINE_REGEX));
  
  if (needsRomanNumeralSort) {
    allChildren.forEach(item => arabicMap[item.name] = replaceRomanWithArabic(item.name));
  }

  allChildren.sort((a, b) => {
    const strA = needsRomanNumeralSort ? arabicMap[a.name] : a.name;
    const strB = needsRomanNumeralSort ? arabicMap[b.name] : b.name;
    return NUMERIC_COLLATOR.compare(strA, strB);
  });

  allChildren.forEach((item, idx) => item.sortOrder = idx);

  // Filter children for processing
  const children = allChildren.filter(item => {
    if (!scanRelativeBase) return true;
    const rel = item.relativePath;
    const filter = scanRelativeBase;
    if (rel.startsWith(filter)) return true;
    if (item.type === 'dir' && filter.startsWith(rel + path.sep)) return true;
    return false;
  });

  // 4. Save Directory Entry (Initial)
  let currentDirId = null;

  if (!options.dryrun) {
    const dirName = relativePath === '' ? 'ROOT' : path.basename(relativePath);
    const dirStat = fs.statSync(fullPath);
    
    const result = insertDirStmt.run(
      parentId,
      dirName,
      relativePath,
      currentImageId,
      JSON.stringify(currentTextIds),
      parentState.sortOrder || 0,
      dirStat.mtime.toISOString()
    );

    // Fetch the ID (needed because ON CONFLICT UPDATE doesn't return reliable lastInsertRowid)
    const dirRow = findDirIdStmt.get(relativePath);
    currentDirId = dirRow.id;
  }

  // 5. Process Children & Calculate Stats
  const nextParentState = {
    inheritedImagePath: currentImagePath,
    inheritedTextIds: currentTextIds
  };

  let recursiveCount = 0;
  let recursiveSize = 0;

  const files = children.filter(c => c.type !== 'dir');
  const subdirs = children.filter(c => c.type === 'dir');

  // Process files in transaction
  if (files.length > 0) {
    const dirDefaultSoundfont = resolveDirDefaultSoundfont(fullPath, relativePath, entries);
    const runFileTx = db.transaction(() => {
      let localCount = 0;
      let localSize = 0;
      for (const child of files) {
        if (limit > 0 && processed >= limit) break;
        const fileSize = processFile(child, currentDirId, entries, currentImagePath, currentTextIds, dirDefaultSoundfont);
        localCount++;
        localSize += fileSize;
      }
      return { count: localCount, size: localSize };
    });
    
    const stats = runFileTx();
    recursiveCount += stats.count;
    recursiveSize += stats.size;
  }

  // Process directories (async recursion)
  for (const child of subdirs) {
    if (limit > 0 && processed >= limit) break;
    if (child.name.startsWith('.')) continue;
    if (child.name === 'node_modules') continue;
    
    // Yield to event loop to allow SIGINT to fire
    await new Promise(r => setImmediate(r));

    const stats = await processDirectory(child.fullPath, child.relativePath, currentDirId, { 
      ...nextParentState, 
      sortOrder: child.sortOrder 
    });
    // console.log(`\rIndexed ${child.relativePath} (${stats.count})\r`);
    recursiveCount += stats.count;
    recursiveSize += stats.size;
  }
    
  // Update stats (skip if this directory is an ancestor of a filtered scan)
  const isFilterAncestor = Boolean(scanRelativeBase && (
    relativePath === '' || scanRelativeBase.startsWith(relativePath + path.sep)
  ));
  if (!options.dryrun && currentDirId !== null && !isFilterAncestor) {
    if (relativePath === '') {
      // Preserve external top-level directories (e.g. modarchive.org, modland.com) in root stats and sort order.
      const subStats = getChildDirsStatsStmt.get(currentDirId);
      const fileStats = getDirectFilesStatsStmt.get(currentDirId);
      updateDirStatsStmt.run(subStats.count + fileStats.count, subStats.size + fileStats.size, currentDirId);

      const topDirs = getChildDirsStmt.all(currentDirId);
      topDirs.sort((a, b) => NUMERIC_COLLATOR.compare(a.name, b.name));
      const reorderTx = db.transaction(() => {
        topDirs.forEach((d, idx) => updateDirSortOrderStmt.run(idx, d.id));
      });
      reorderTx();
    } else {
      updateDirStatsStmt.run(recursiveCount, recursiveSize, currentDirId);
    }
  }
  
  return { count: recursiveCount, size: recursiveSize };
}

function processFile(child, directoryId, dirEntries, dirImagePath, dirTextIds, dirDefaultSoundfont) {
  const { fullPath, relativePath, name, ext, sortOrder } = child;
  
  const stat = fs.statSync(fullPath);

  // Check for incremental skip
  if (!options.force && options.skipUnmodified && existingFiles.has(relativePath)) {
    const cached = existingFiles.get(relativePath);
    if (cached.mtime === stat.mtime.toISOString()) {
      // File hasn't changed.
      // Check if sort order needs update
      if (!options.dryrun && cached.sort_order !== sortOrder) {
        updateSortOrderStmt.run(sortOrder, relativePath);
      }
      
      skipped++;
      count++;
      if (!options.verbose && count % 100 === 0) {
        process.stdout.write(`\rProcessed ${count} files (Skipped: ${skipped})...`);
      }
      seenPaths.add(relativePath);
      return stat.size;
    }
  }
  
  const buffer = fs.readFileSync(fullPath);

  // Content Hashes (MD5 for unified song_id; legacy SHA-256 in old_song_id for old links)
  const md5 = crypto.createHash('md5').update(buffer).digest('hex');
  const songId = songIdFromMd5(md5);
  const oldSongId = crypto.createHash('sha256').update(buffer).digest().toString('base64url').substring(0, 8);
  const extension = ext.substring(1);

  // Metadata
  const meta = parseMetadata(buffer, extension, relativePath);
  const title = meta.title || path.basename(name, ext);
  const system = meta.system !== undefined ? meta.system : detectSystemFromPath(relativePath);

  // --- Sidecar Resolution for File ---
  
  // 1. Image
  const baseName = path.basename(name, ext);
  const specificImageName = findSpecificSidecar(dirEntries, baseName, ['png', 'jpg', 'jpeg', 'gif', 'webp']);
  const finalImagePath = specificImageName ? path.join(path.dirname(relativePath), specificImageName) : dirImagePath;
  
  const finalImageId = !options.dryrun ? getImageId(finalImagePath) : null;

  // 2. Text
  const specificTextName = findSpecificSidecar(dirEntries, baseName, ['txt', 'text', 'doc']);
  let finalTextIds = dirTextIds;
  
  if (specificTextName) {
    try {
      const content = fs.readFileSync(path.join(path.dirname(fullPath), specificTextName), 'utf8');
      if (!options.dryrun) {
        const id = getTextId(content);
        if (id) {
          finalTextIds = [id, ...dirTextIds];
        }
      }
    } catch (e) {}
  }

  // 3. Soundfont (MIDI only)
  let soundfont = null;
  if (extension === 'mid' || extension === 'midi') {
    const header = buffer.subarray(0, 1024).toString('utf8');
    const match = header.match(SF2_REGEX);

    if (match && match[1]) {
      const sfNameLower = match[1].toLowerCase();
      const sfEntry = dirEntries.find(e => e.isFile() && e.name.toLowerCase() === sfNameLower);
      if (sfEntry) {
        soundfont = path.join(path.dirname(relativePath), sfEntry.name);
      } else if (options.verbose) {
        console.warn(chalk.yellow(`[WARN] ${relativePath}: SF2 tag "${match[1]}" not found in directory`));
      }
    }

    if (!soundfont) {
      const sfName = findSpecificSidecar(dirEntries, baseName, ['sf2']);
      if (sfName) {
        soundfont = path.join(path.dirname(relativePath), sfName);
      }
    }

    if (!soundfont && dirDefaultSoundfont) {
      soundfont = dirDefaultSoundfont;
    }
  }

  if (options.verbose) {
    const sfLabel = soundfont ? chalk.cyan(` [SF2: ${path.basename(soundfont)}]`) : '';
    console.log(chalk.green(`[ADD] ${relativePath}`) + sfLabel);
  }

  if (!options.dryrun) {
    insertMusicStmt.run(
      directoryId,
      name,
      relativePath,
      extension,
      songId,
      oldSongId,
      title,
      meta.artist || null,
      meta.contributor || null,
      meta.game || null,
      system,
      meta.copyright || null,
      stat.size,
      stat.mtime.toISOString(),
      null,
      finalImageId,
      JSON.stringify(finalTextIds),
      soundfont,
      md5,
      sortOrder,
      SOURCES.LOCAL,
      null
    );
  }

  if (existingFiles.has(relativePath)) {
    modifiedCount++;
  } else {
    addedCount++;
  }

  seenPaths.add(relativePath);
  processed++;
  if (processedSamples.length < 5) {
    processedSamples.push(relativePath);
  } else if (processed % 5 === 0) {
    const r = Math.floor(Math.random() * processed);
    if (r < 5) {
      processedSamples[r] = relativePath;
    }
  }

  count++;
  if (!options.verbose && count % 100 === 0) {
    process.stdout.write(`\rProcessed ${count} files (Skipped: ${skipped})...`);
  }
  
  return stat.size;
}

// Start
const startTime = Date.now();
// Start with root
processDirectory(CATALOG_DIR, '')
  .then(() => {
    console.log(chalk.green(`\nDone in ${((Date.now() - startTime) / 1000).toFixed(2)}s`));
    
    // Identify deleted files
    const pathsToDelete = [];
    if (limit === 0 || processed < limit) {
      for (const [p] of existingFiles) {
        if (!seenPaths.has(p)) {
          // Only delete if it falls within the current scan filter
          let inScope = true;
          if (scanRelativeBase) {
             inScope = p.startsWith(scanRelativeBase);
          }
          
          if (inScope) {
             pathsToDelete.push(p);
          }
        }
      }
    }

    if (pathsToDelete.length > 0) {
      if (options.verbose) console.log(chalk.yellow(`Found ${pathsToDelete.length} orphaned entries...`));
      
      if (!options.dryrun) {
        const deleteStmt = db.prepare('DELETE FROM music WHERE path = ? AND source_id = ?');
        const deleteTransaction = db.transaction((paths) => {
          for (const p of paths) {
            deleteStmt.run(p, SOURCES.LOCAL);
          }
        });
        deleteTransaction(pathsToDelete);
      }
    }

    if (!options.dryrun) {
      let deletedDirs = 0;
      let changes;
      const deleteEmptyDirsStmt = db.prepare(`
        DELETE FROM directories 
        WHERE NOT EXISTS (SELECT 1 FROM music WHERE directory_id = directories.id) 
          AND NOT EXISTS (SELECT 1 FROM directories AS child WHERE child.parent_id = directories.id)
      `);
      do {
        const info = deleteEmptyDirsStmt.run();
        changes = info.changes;
        deletedDirs += changes;
      } while (changes > 0);

      if (deletedDirs > 0) {
        console.log(chalk.yellow(`Removed ${deletedDirs} orphaned directories...`));
      }
    }

    let finalCount = 0;
    if (!options.dryrun) {
      try {
        const row = db.prepare('SELECT COUNT(*) as count FROM music WHERE source_id = ?').get(SOURCES.LOCAL);
        finalCount = row ? row.count : 0;
      } catch (e) {}
    } else {
      finalCount = initialCount + addedCount - pathsToDelete.length;
    }

    const removedCount = pathsToDelete.length;

    console.log(chalk.gray('───────────────────────────────────────────────────'));
    console.log('Run Summary');
    console.log(chalk.gray('───────────────────────────────────────────────────'));
    console.log(`Total songs before: ${chalk.white(initialCount)}`);
    console.log(`Added:              ${chalk.green(addedCount)}`);
    console.log(`Modified:           ${chalk.yellow(modifiedCount)}`);
    console.log(`Removed:            ${chalk.red(removedCount)}`);
    console.log(`Total songs after:  ${chalk.white(finalCount)}`);
    console.log(chalk.gray('───────────────────────────────────────────────────'));

    if (processedSamples.length > 0) {
      console.log(chalk.cyan('Sample of processed files:'));
      processedSamples.forEach(p => console.log(` - ${p}`));
    }

    if (!options.dryrun) {
      console.log(`Database saved to ${DB_PATH}`);
    }
  })
  .catch(err => {
    console.error(chalk.red('Error during scan:'), err);
  })
  .finally(() => {
    db.pragma('wal_checkpoint(TRUNCATE)'); // Forces all WAL data into the .db file
    db.close();
  });

module.exports = {
  importHvscCatalog,
};
