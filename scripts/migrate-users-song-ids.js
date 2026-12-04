#!/usr/bin/env node

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { Command } = require('commander');
const chalk = require('chalk');

const DEFAULT_USERS_DB = path.resolve(__dirname, '../server/users.db');
const DEFAULT_MAP_PATH = path.resolve(__dirname, '../server/song-id-map.json');

const program = new Command();
program
  .name('migrate-users-song-ids')
  .description('Rewrite legacy SHA-256 song_id values to MD5 in playbacks and favorites playlists in users.db.')
  .option('--users-db <path>', 'Path to users.db', DEFAULT_USERS_DB)
  .option('--map <path>', 'Path to old_song_id -> new_song_id JSON map', DEFAULT_MAP_PATH)
  .option('-d, --dryrun', 'Report counts without modifying users.db', false)
  .parse(process.argv);

const options = program.opts();
const usersDbPath = path.resolve(options.usersDb);
const mapPath = path.resolve(options.map);

const t0 = Date.now();
const idMap = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
const mapEntries = Object.entries(idMap);
const newIdSet = new Set(Object.values(idMap));

console.log(chalk.cyan(`Loaded ${mapEntries.length.toLocaleString()} song_id mappings from ${mapPath}`));

const db = new Database(usersDbPath, { readonly: Boolean(options.dryrun) });

const totalPlaybacks = db.prepare('SELECT COUNT(*) AS c FROM playbacks').get().c;
const playlists = db.prepare("SELECT id, items FROM playlists WHERE type = 'favorites'").all();

let favItemsTotal = 0;
let favItemsToUpdate = 0;
let favItemsAlreadyNew = 0;
let favItemsUnmapped = 0;
const updatedPlaylists = [];

for (const pl of playlists) {
  const items = JSON.parse(pl.items || '[]');
  let changed = false;
  for (const item of items) {
    favItemsTotal++;
    const oldId = item.songId;
    if (!oldId) continue;
    if (Object.prototype.hasOwnProperty.call(idMap, oldId)) {
      const nextId = idMap[oldId];
      if (nextId !== oldId) {
        item.songId = nextId;
        changed = true;
      }
      favItemsToUpdate++;
    } else if (newIdSet.has(oldId)) {
      favItemsAlreadyNew++;
    } else {
      favItemsUnmapped++;
    }
  }
  if (changed) {
    updatedPlaylists.push({ id: pl.id, itemsJson: JSON.stringify(items) });
  }
}

if (options.dryrun) {
  let playbacksMatched = 0;
  let playbacksAlreadyNew = 0;
  let playbacksUnmapped = 0;
  for (const row of db.prepare('SELECT song_id, COUNT(*) AS c FROM playbacks GROUP BY song_id').iterate()) {
    if (Object.prototype.hasOwnProperty.call(idMap, row.song_id)) {
      playbacksMatched += row.c;
    } else if (newIdSet.has(row.song_id)) {
      playbacksAlreadyNew += row.c;
    } else {
      playbacksUnmapped += row.c;
    }
  }

  console.log(chalk.gray('───────────────────────────────────────────────────'));
  console.log(`Playbacks total:      ${chalk.white(totalPlaybacks.toLocaleString())}`);
  console.log(`  to update:          ${chalk.green(playbacksMatched.toLocaleString())}`);
  console.log(`  already migrated:   ${chalk.gray(playbacksAlreadyNew.toLocaleString())}`);
  console.log(`  unmapped:           ${chalk.yellow(playbacksUnmapped.toLocaleString())}`);
  console.log(`Favorites total:      ${chalk.white(favItemsTotal.toLocaleString())} across ${playlists.length.toLocaleString()} playlists`);
  console.log(`  to update:          ${chalk.green(favItemsToUpdate.toLocaleString())} (${updatedPlaylists.length.toLocaleString()} playlists)`);
  console.log(`  already migrated:   ${chalk.gray(favItemsAlreadyNew.toLocaleString())}`);
  console.log(`  unmapped:           ${chalk.yellow(favItemsUnmapped.toLocaleString())}`);
  console.log(chalk.gray('───────────────────────────────────────────────────'));
  console.log(chalk.yellow(`Dry run complete in ${((Date.now() - t0) / 1000).toFixed(2)}s. No changes written.`));
  db.close();
  process.exit(0);
}

const applyUserMigration = db.transaction(() => {
  db.exec('CREATE TEMP TABLE _song_id_map (old_id TEXT PRIMARY KEY, new_id TEXT NOT NULL)');
  const insertMapStmt = db.prepare('INSERT OR REPLACE INTO _song_id_map (old_id, new_id) VALUES (?, ?)');
  for (const [oldId, newId] of mapEntries) {
    insertMapStmt.run(oldId, newId);
  }

  const pbResult = db.prepare(`
    UPDATE playbacks
    SET song_id = (SELECT new_id FROM _song_id_map WHERE old_id = playbacks.song_id)
    WHERE song_id IN (SELECT old_id FROM _song_id_map)
  `).run();

  const updatePlaylistStmt = db.prepare('UPDATE playlists SET items = ? WHERE id = ?');
  for (const pl of updatedPlaylists) {
    updatePlaylistStmt.run(pl.itemsJson, pl.id);
  }

  db.exec('DROP TABLE _song_id_map');
  return pbResult.changes;
});

const playbacksUpdated = applyUserMigration();
db.pragma('wal_checkpoint(TRUNCATE)');
db.close();

console.log(chalk.gray('───────────────────────────────────────────────────'));
console.log(`Playbacks updated:    ${chalk.green(playbacksUpdated.toLocaleString())} / ${totalPlaybacks.toLocaleString()}`);
console.log(`Favorites updated:    ${chalk.green(favItemsToUpdate.toLocaleString())} / ${favItemsTotal.toLocaleString()} (${updatedPlaylists.length.toLocaleString()} playlists)`);
console.log(`Favorites already MD5:${chalk.gray(favItemsAlreadyNew.toLocaleString())}`);
console.log(`Favorites unmapped:   ${chalk.yellow(favItemsUnmapped.toLocaleString())}`);
console.log(chalk.gray('───────────────────────────────────────────────────'));
console.log(chalk.green(`Migrated ${usersDbPath} in ${((Date.now() - t0) / 1000).toFixed(2)}s.`));
