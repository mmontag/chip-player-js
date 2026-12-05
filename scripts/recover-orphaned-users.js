#!/usr/bin/env node

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { Command } = require('commander');
const chalk = require('chalk');
const { buildCatalogPathIndex, resolveOrphanPath } = require('./build-orphan-recovery-map');

const DEFAULT_USERS_DB = path.resolve(__dirname, '../server/users.db');
const DEFAULT_MAP_PATH = path.resolve(__dirname, '../server/orphan-recovery-map.json');
const DEFAULT_CATALOG_DB = path.resolve(__dirname, '../server/catalog.db');

/**
 * Rewrites orphaned favorite items using bySongId (and optional path fallback),
 * deduplicating any recovered songId collisions within the same playlist while
 * keeping the earliest mtime.
 */
function recoverPlaylistFavorites(items, bySongId, { liveIds = null, resolveFallbackPath = null } = {}) {
  let recoveredCount = 0;
  let duplicatesMerged = 0;
  const recoveredByLayer = {};
  const touchedSongIds = new Set();

  // Pass 1: rewrite matched orphaned entries
  const rewritten = items.map((rawItem) => {
    const item = { ...rawItem };
    const oldId = item.songId;

    if (oldId && Object.prototype.hasOwnProperty.call(bySongId, oldId)) {
      const target = bySongId[oldId];
      if (!liveIds || !liveIds.has(oldId)) {
        item.songId = target.songId;
        if (target.path) item.path = target.path;
        recoveredCount++;
        recoveredByLayer[target.layer] = (recoveredByLayer[target.layer] || 0) + 1;
        touchedSongIds.add(target.songId);
        return item;
      }
    }

    if (resolveFallbackPath && item.path && (!oldId || (liveIds && !liveIds.has(oldId)))) {
      const hit = resolveFallbackPath(item.path);
      if (hit) {
        item.songId = hit.row.song_id;
        item.path = hit.row.path;
        recoveredCount++;
        recoveredByLayer[hit.layer] = (recoveredByLayer[hit.layer] || 0) + 1;
        touchedSongIds.add(hit.row.song_id);
        return item;
      }
    }

    return item;
  });

  if (recoveredCount === 0) {
    return { items, changed: false, recoveredCount: 0, duplicatesMerged: 0, recoveredByLayer };
  }

  // Pass 2: deduplicate only songIds touched by recovery
  const deduped = [];
  const indexByTouchedId = new Map();

  for (const item of rewritten) {
    const sid = item.songId;
    if (sid && touchedSongIds.has(sid)) {
      if (indexByTouchedId.has(sid)) {
        const existingIdx = indexByTouchedId.get(sid);
        const existing = deduped[existingIdx];
        if (typeof item.mtime === 'number' && (typeof existing.mtime !== 'number' || item.mtime < existing.mtime)) {
          existing.mtime = item.mtime;
        }
        duplicatesMerged++;
        continue;
      }
      indexByTouchedId.set(sid, deduped.length);
    }
    deduped.push(item);
  }

  return {
    items: deduped,
    changed: true,
    recoveredCount,
    duplicatesMerged,
    recoveredByLayer,
  };
}

function main() {
  const program = new Command();
  program
    .name('recover-orphaned-users')
    .description('Recover orphaned playbacks and favorites in users.db using an orphan-recovery-map.json file.')
    .option('--users-db <path>', 'Path to users.db', DEFAULT_USERS_DB)
    .option('--map <path>', 'Path to orphan-recovery-map.json', DEFAULT_MAP_PATH)
    .option('--catalog-db <path>', 'Optional live catalog.db for live-ID safety check & fallback path resolution', DEFAULT_CATALOG_DB)
    .option('-d, --dryrun', 'Report counts without modifying users.db', false)
    .parse(process.argv);

  const options = program.opts();
  const usersDbPath = path.resolve(options.usersDb);
  const mapPath = path.resolve(options.map);
  const catalogDbPath = options.catalogDb ? path.resolve(options.catalogDb) : null;

  const t0 = Date.now();
  const mapFile = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
  const rawBySongId = mapFile.bySongId || mapFile;
  const mapOptions = mapFile.options || { includeFamicompo: true, includeVgm: false };

  let catalogIndex = null;
  if (catalogDbPath && fs.existsSync(catalogDbPath)) {
    const catDb = new Database(catalogDbPath, { readonly: true });
    catalogIndex = buildCatalogPathIndex(catDb);
    catDb.close();
  }

  // Filter map against live catalog if provided (never overwrite a live song_id)
  const bySongId = Object.create(null);
  let skippedLive = 0;
  for (const [oldId, target] of Object.entries(rawBySongId)) {
    if (catalogIndex && catalogIndex.liveById.has(oldId)) {
      skippedLive++;
      continue;
    }
    if (catalogIndex && !catalogIndex.liveById.has(target.songId)) {
      continue;
    }
    bySongId[oldId] = target;
  }

  console.log(chalk.cyan(`Loaded ${Object.keys(bySongId).length.toLocaleString()} recovery entries from ${mapPath}`));
  if (skippedLive > 0) {
    console.log(chalk.gray(`Skipped ${skippedLive.toLocaleString()} entries whose oldId is already live in catalog.db.`));
  }

  const db = new Database(usersDbPath, { readonly: Boolean(options.dryrun) });

  const totalPlaybacks = db.prepare('SELECT COUNT(*) AS c FROM playbacks').get().c;
  const playlists = db.prepare("SELECT id, items FROM playlists WHERE type = 'favorites'").all();

  // Discover any extra favorite path matches on this users.db (e.g., prod-only favorites)
  const extraPlaybackMappings = Object.create(null);
  const resolveFallbackPath = catalogIndex
    ? (p) => resolveOrphanPath(p, catalogIndex, mapOptions)
    : null;

  let favTotalBefore = 0;
  let favTotalAfter = 0;
  let favRecoveredTotal = 0;
  let favDupesMergedTotal = 0;
  const favByLayer = {};
  const playlistUpdates = [];

  for (const pl of playlists) {
    const items = JSON.parse(pl.items || '[]');
    favTotalBefore += items.length;

    // Track any newly path-resolved old songIds so playbacks on the same users.db also recover
    if (resolveFallbackPath) {
      for (const item of items) {
        if (item.songId && !Object.prototype.hasOwnProperty.call(bySongId, item.songId)
            && (!catalogIndex || !catalogIndex.liveById.has(item.songId)) && item.path) {
          const hit = resolveFallbackPath(item.path);
          if (hit) {
            extraPlaybackMappings[item.songId] = {
              songId: hit.row.song_id,
              path: hit.row.path,
              layer: hit.layer,
            };
          }
        }
      }
    }

    const res = recoverPlaylistFavorites(items, bySongId, {
      liveIds: catalogIndex ? catalogIndex.liveById : null,
      resolveFallbackPath,
    });
    favTotalAfter += res.items.length;
    if (res.changed) {
      favRecoveredTotal += res.recoveredCount;
      favDupesMergedTotal += res.duplicatesMerged;
      for (const [layer, count] of Object.entries(res.recoveredByLayer)) {
        favByLayer[layer] = (favByLayer[layer] || 0) + count;
      }
      playlistUpdates.push({ id: pl.id, itemsJson: JSON.stringify(res.items) });
    }
  }

  // Merge any extra favorite-discovered mappings for playbacks
  const combinedBySongId = Object.assign(Object.create(null), bySongId, extraPlaybackMappings);

  // Audit playbacks by layer
  let pbMatched = 0;
  const pbByLayer = {};
  const matchedOldIds = [];
  for (const row of db.prepare('SELECT song_id, COUNT(*) AS c FROM playbacks GROUP BY song_id').iterate()) {
    const target = combinedBySongId[row.song_id];
    if (target) {
      pbMatched += row.c;
      pbByLayer[target.layer] = (pbByLayer[target.layer] || 0) + row.c;
      matchedOldIds.push([row.song_id, target.songId]);
    }
  }

  console.log(chalk.gray('───────────────────────────────────────────────────'));
  console.log(`Target users.db:        ${chalk.white(usersDbPath)}`);
  console.log(`Playbacks total:        ${chalk.white(totalPlaybacks.toLocaleString())}`);
  console.log(`  playbacks to recover: ${chalk.green(pbMatched.toLocaleString())} (${matchedOldIds.length.toLocaleString()} distinct IDs)`);
  console.log(`  by layer:             ${chalk.gray(JSON.stringify(pbByLayer))}`);
  console.log(`Favorites total before: ${chalk.white(favTotalBefore.toLocaleString())} across ${playlists.length.toLocaleString()} playlists`);
  console.log(`  favorites to recover: ${chalk.green(favRecoveredTotal.toLocaleString())} (${playlistUpdates.length.toLocaleString()} playlists)`);
  console.log(`  duplicates merged:    ${chalk.yellow(favDupesMergedTotal.toLocaleString())}`);
  console.log(`  favorites total after:${chalk.white(favTotalAfter.toLocaleString())}`);
  console.log(`  by layer:             ${chalk.gray(JSON.stringify(favByLayer))}`);
  console.log(chalk.gray('───────────────────────────────────────────────────'));

  if (options.dryrun) {
    console.log(chalk.yellow(`Dry run complete in ${((Date.now() - t0) / 1000).toFixed(2)}s. No changes written.`));
    db.close();
    process.exit(0);
  }

  const applyRecovery = db.transaction(() => {
    let pbChanges = 0;
    if (matchedOldIds.length > 0) {
      db.exec('CREATE TEMP TABLE _orphan_recovery_map (old_id TEXT PRIMARY KEY, new_id TEXT NOT NULL)');
      const insertStmt = db.prepare('INSERT OR REPLACE INTO _orphan_recovery_map (old_id, new_id) VALUES (?, ?)');
      for (const [oldId, newId] of matchedOldIds) {
        insertStmt.run(oldId, newId);
      }
      pbChanges = db.prepare(`
        UPDATE playbacks
        SET song_id = (SELECT new_id FROM _orphan_recovery_map WHERE old_id = playbacks.song_id)
        WHERE song_id IN (SELECT old_id FROM _orphan_recovery_map)
      `).run().changes;
      db.exec('DROP TABLE _orphan_recovery_map');
    }

    const updatePlaylistStmt = db.prepare('UPDATE playlists SET items = ? WHERE id = ?');
    for (const pl of playlistUpdates) {
      updatePlaylistStmt.run(pl.itemsJson, pl.id);
    }

    return pbChanges;
  });

  const pbUpdated = applyRecovery();
  db.pragma('wal_checkpoint(TRUNCATE)');
  db.close();

  console.log(chalk.green(
    `Recovered ${pbUpdated.toLocaleString()} playbacks and ${favRecoveredTotal.toLocaleString()} favorites ` +
    `(${favDupesMergedTotal.toLocaleString()} duplicates merged) in ${((Date.now() - t0) / 1000).toFixed(2)}s.`
  ));
}

if (require.main === module) {
  main();
}

module.exports = {
  recoverPlaylistFavorites,
};
