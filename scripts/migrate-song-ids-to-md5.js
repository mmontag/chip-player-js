#!/usr/bin/env node

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { Command } = require('commander');
const chalk = require('chalk');
const { SOURCES, ensureSourceSchema, songIdFromMd5 } = require('../server/sources');

const DEFAULT_CATALOG_DB = path.resolve(__dirname, '../server/catalog.db');
const DEFAULT_CATALOG_DIR = path.resolve(__dirname, '../catalog');
const DEFAULT_MAP_OUT = path.resolve(__dirname, '../server/song-id-map.json');

const program = new Command();
program
  .name('migrate-song-ids-to-md5')
  .description('Migrate local (source_id = 0) song_id values from SHA-256 to MD5, storing legacy IDs in old_song_id.')
  .option('--db <path>', 'Path to catalog.db', DEFAULT_CATALOG_DB)
  .option('--catalog-dir <path>', 'Path to local catalog root', DEFAULT_CATALOG_DIR)
  .option('--map-out <path>', 'Output path for old_song_id -> new_song_id JSON map', DEFAULT_MAP_OUT)
  .option('-d, --dryrun', 'Audit and compute hashes without writing to DB or map file', false)
  .option('--allow-missing', 'Skip rows whose files are missing on disk and lack md5', false)
  .parse(process.argv);

const options = program.opts();
const dbPath = path.resolve(options.db);
const catalogDir = path.resolve(options.catalogDir);
const mapOutPath = path.resolve(options.mapOut);

const t0 = Date.now();
const db = new Database(dbPath, { readonly: Boolean(options.dryrun) });

if (!options.dryrun) {
  ensureSourceSchema(db);
}

const columns = new Set(db.prepare('PRAGMA table_info(music)').all().map((c) => c.name));
const hasOldSongIdCol = columns.has('old_song_id');

const rows = db.prepare(
  hasOldSongIdCol
    ? 'SELECT id, path, song_id, md5 FROM music WHERE source_id = ? AND old_song_id IS NULL'
    : 'SELECT id, path, song_id, md5 FROM music WHERE source_id = ?'
).all(SOURCES.LOCAL);

console.log(chalk.cyan(`Loaded ${rows.length.toLocaleString()} unmigrated local tracks from ${dbPath}`));

let reusedMd5 = 0;
let hashedFromDisk = 0;
const missingFiles = [];
const updates = [];
const idMap = Object.create(null);

// Also preserve any already-migrated rows in idMap so re-runs still produce a complete map.
if (hasOldSongIdCol) {
  const alreadyMigrated = db.prepare(
    'SELECT old_song_id, song_id FROM music WHERE source_id = ? AND old_song_id IS NOT NULL'
  ).all(SOURCES.LOCAL);
  for (const r of alreadyMigrated) {
    idMap[r.old_song_id] = r.song_id;
  }
  if (alreadyMigrated.length > 0) {
    console.log(chalk.gray(`Included ${alreadyMigrated.length.toLocaleString()} already-migrated rows in mapping.`));
  }
}

for (let i = 0; i < rows.length; i++) {
  const row = rows[i];
  let md5 = row.md5;

  if (md5) {
    reusedMd5++;
  } else {
    const fullPath = path.join(catalogDir, row.path);
    if (!fs.existsSync(fullPath)) {
      missingFiles.push(row.path);
      continue;
    }
    const buf = fs.readFileSync(fullPath);
    md5 = crypto.createHash('md5').update(buf).digest('hex');
    hashedFromDisk++;
    if (hashedFromDisk % 5000 === 0) {
      const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
      process.stdout.write(`\rHashed ${hashedFromDisk.toLocaleString()} files from disk (${elapsed}s)...`);
    }
  }

  const newSongId = songIdFromMd5(md5);
  updates.push({ id: row.id, newSongId, md5 });
  idMap[row.song_id] = newSongId;
}

if (hashedFromDisk >= 5000) {
  process.stdout.write('\n');
}

const hashElapsed = ((Date.now() - t0) / 1000).toFixed(2);
console.log(chalk.gray('───────────────────────────────────────────────────'));
console.log(`Reused existing MD5:  ${chalk.white(reusedMd5.toLocaleString())}`);
console.log(`Hashed from disk:     ${chalk.white(hashedFromDisk.toLocaleString())} (${hashElapsed}s)`);
console.log(`Missing on disk:      ${missingFiles.length ? chalk.red(missingFiles.length.toLocaleString()) : chalk.green('0')}`);
console.log(`Unique ID mappings:   ${chalk.white(Object.keys(idMap).length.toLocaleString())}`);
console.log(chalk.gray('───────────────────────────────────────────────────'));

if (missingFiles.length > 0) {
  console.log(chalk.yellow('Sample missing files:'));
  for (const p of missingFiles.slice(0, 20)) {
    console.log(` - ${p}`);
  }
  if (!options.allowMissing) {
    console.error(chalk.red('Aborting before writing: missing files detected. Re-run with --allow-missing to skip them.'));
    db.close();
    process.exit(1);
  }
}

if (options.dryrun) {
  console.log(chalk.yellow('Dry run complete. No changes written.'));
  db.close();
  process.exit(0);
}

fs.writeFileSync(mapOutPath, JSON.stringify(idMap), 'utf8');
console.log(chalk.green(`Wrote mapping to ${mapOutPath} (${(fs.statSync(mapOutPath).size / (1024 * 1024)).toFixed(2)} MB)`));

const updateStart = Date.now();
const musicAuTrigger = db.prepare(
  "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'music_au'"
).get();

const updateStmt = db.prepare('UPDATE music SET old_song_id = song_id, song_id = ?, md5 = ? WHERE id = ?');

const applyMigration = db.transaction((items) => {
  // Pause FTS update trigger: song_id, old_song_id, and md5 are not FTS columns.
  if (musicAuTrigger) {
    db.exec('DROP TRIGGER music_au');
  }
  for (const item of items) {
    updateStmt.run(item.newSongId, item.md5, item.id);
  }
  if (musicAuTrigger) {
    db.exec(musicAuTrigger.sql);
  }
});

applyMigration(updates);
db.pragma('wal_checkpoint(TRUNCATE)');
db.close();

console.log(chalk.green(
  `Migrated ${updates.length.toLocaleString()} local tracks in ${((Date.now() - updateStart) / 1000).toFixed(2)}s ` +
  `(total ${((Date.now() - t0) / 1000).toFixed(2)}s).`
));
