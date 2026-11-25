#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { Command } = require('commander');
const { table } = require('table');
const chalk = require('chalk');

const BACKDATED_MTIME = 1704067200; // 2024-01-01 00:00:00 UTC
const DEFAULT_CUTOFF_SEC = 1719396670; // 2024-06-26 10:11:10 UTC (earliest real favorite mtime)
const MAX_COLLAPSED_FAVS = 20;
const SMEAR_RATE_PER_DAY = 10;
const SECONDS_PER_DAY = 86400;
const TIMEZONE = 'America/Los_Angeles';

const ptMonthFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: TIMEZONE,
  year: 'numeric',
  month: '2-digit',
});

/**
 * Format Unix seconds to YYYY-MM in Pacific Time (matches dashboard-stats.js).
 */
function formatMonthPt(epochSec) {
  return ptMonthFormatter.format(new Date(epochSec * 1000));
}

/**
 * Format Unix seconds to YYYY-MM-DD HH:MM:SS UTC for diagnostics.
 */
function formatUtc(epochSec) {
  return new Date(epochSec * 1000).toISOString().replace('T', ' ').slice(0, 19);
}

/**
 * Compute synthetic timestamps for a user's backdated favorites, preserving order.
 */
function computeSmearedMtimes({ createdAt, lastLogin, items }) {
  const backdatedIndices = [];
  let earliestRealMtime = null;

  for (let idx = 0; idx < items.length; idx++) {
    const mtime = Number(items[idx].mtime);
    if (mtime === BACKDATED_MTIME) {
      backdatedIndices.push(idx);
    } else if (Number.isFinite(mtime) && mtime > 0) {
      if (earliestRealMtime === null || mtime < earliestRealMtime) {
        earliestRealMtime = mtime;
      }
    }
  }

  const count = backdatedIndices.length;
  if (count === 0) {
    return { backdatedIndices, branch: 'none', mtimes: [] };
  }

  const mtimes = new Array(count);

  if (lastLogin === createdAt) {
    if (count <= MAX_COLLAPSED_FAVS) {
      mtimes.fill(createdAt);
      return { backdatedIndices, branch: 'eq_login_collapsed', mtimes };
    }

    const stepSec = SECONDS_PER_DAY / SMEAR_RATE_PER_DAY;
    const cap = earliestRealMtime !== null && earliestRealMtime > createdAt
      ? earliestRealMtime
      : Infinity;

    for (let i = 0; i < count; i++) {
      mtimes[i] = Math.min(createdAt + Math.floor(i * stepSec), cap);
    }
    return { backdatedIndices, branch: 'eq_login_10_per_day', mtimes };
  }

  const cutoff = createdAt > DEFAULT_CUTOFF_SEC
    ? (earliestRealMtime ?? createdAt)
    : (earliestRealMtime !== null ? Math.min(DEFAULT_CUTOFF_SEC, earliestRealMtime) : DEFAULT_CUTOFF_SEC);

  const end = Math.max(createdAt, Math.min(lastLogin, cutoff));
  const span = end - createdAt;

  let branch = 'active_pre_cutoff';
  if (createdAt > DEFAULT_CUTOFF_SEC) {
    branch = 'post_cutoff_fallback';
  } else if (lastLogin >= DEFAULT_CUTOFF_SEC) {
    branch = 'active_capped_at_cutoff';
  }

  for (let i = 0; i < count; i++) {
    mtimes[i] = Math.floor(createdAt + (i / count) * span);
  }

  return { backdatedIndices, branch, mtimes };
}

/**
 * Increment a month counter map for each item's mtime.
 */
function addMonthlyCounts(monthMap, items) {
  for (const item of items) {
    const mtime = Number(item.mtime);
    if (!Number.isFinite(mtime) || mtime <= 0) continue;
    const key = formatMonthPt(mtime);
    monthMap.set(key, (monthMap.get(key) || 0) + 1);
  }
}

/**
 * Clear derived dashboard cache tables so /dashboard recomputes from smeared users.db.
 */
function clearDashboardCache(cacheDbPath) {
  if (!fs.existsSync(cacheDbPath)) {
    console.log(chalk.gray(`Dashboard cache not found at ${cacheDbPath}; skipping cache clear.`));
    return;
  }
  const cacheDb = new Database(cacheDbPath);
  const tables = cacheDb
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map(r => r.name);

  if (tables.includes('dashboard_daily_stats')) {
    cacheDb.prepare('DELETE FROM dashboard_daily_stats').run();
  }
  if (tables.includes('dashboard_cache')) {
    cacheDb.prepare('DELETE FROM dashboard_cache').run();
  }
  cacheDb.close();
  console.log(chalk.green(`✓ Cleared derived dashboard cache at ${cacheDbPath}`));
}

async function main() {
  const program = new Command();
  program
    .name('experiment-smear-favorites')
    .description('Smear backdated Jan 1 2024 favorites across each user\'s active history.')
    .option('-d, --dry-run', 'Preview changes without modifying databases', false)
    .option('-v, --verbose', 'Print per-user edge-case details', false)
    .option('--db <path>', 'Target user database path', path.resolve(__dirname, '../server/users.db'))
    .option('--backup <path>', 'Backup path for unsmeared database', path.resolve(__dirname, '../server/users-unsmeared.db'))
    .option('--cache-db <path>', 'Dashboard cache database path', path.resolve(__dirname, '../server/dashboard-cache.db'))
    .option('--no-cache-clear', 'Skip clearing dashboard-cache.db after applying')
    .parse(process.argv);

  const options = program.opts();
  const dbPath = path.resolve(options.db);
  const backupPath = path.resolve(options.backup);
  const cacheDbPath = path.resolve(options.cacheDb);

  if (!fs.existsSync(dbPath)) {
    console.error(chalk.red(`Error: Database not found at ${dbPath}`));
    process.exit(1);
  }

  const db = new Database(dbPath, { readonly: options.dryRun });

  const rows = db.prepare(`
    SELECT p.rowid AS rowid, p.user_id, p.items, u.created_at, u.last_login
    FROM playlists p
    JOIN users u ON u.id = p.user_id
    WHERE p.type = 'favorites'
  `).all();

  const branchStats = new Map();
  const beforeMonths = new Map();
  const afterMonths = new Map();
  const updates = [];

  let totalFavoritesBefore = 0;
  let totalFavoritesAfter = 0;
  let remainingBackdated = 0;
  let minSmeared = Infinity;
  let maxSmeared = -Infinity;

  for (const row of rows) {
    const items = JSON.parse(row.items);
    totalFavoritesBefore += items.length;
    addMonthlyCounts(beforeMonths, items);

    const { backdatedIndices, branch, mtimes } = computeSmearedMtimes({
      createdAt: row.created_at,
      lastLogin: row.last_login,
      items,
    });

    if (backdatedIndices.length === 0) {
      totalFavoritesAfter += items.length;
      addMonthlyCounts(afterMonths, items);
      continue;
    }

    const updatedItems = items.map(item => ({ ...item }));
    for (let i = 0; i < backdatedIndices.length; i++) {
      const idx = backdatedIndices[i];
      const ts = mtimes[i];
      updatedItems[idx].mtime = ts;
      if (ts < minSmeared) minSmeared = ts;
      if (ts > maxSmeared) maxSmeared = ts;
      if (ts === BACKDATED_MTIME) remainingBackdated++;
    }

    totalFavoritesAfter += updatedItems.length;
    addMonthlyCounts(afterMonths, updatedItems);
    updates.push({ rowid: row.rowid, itemsJson: JSON.stringify(updatedItems) });

    const stat = branchStats.get(branch) || { users: 0, favs: 0 };
    stat.users += 1;
    stat.favs += backdatedIndices.length;
    branchStats.set(branch, stat);

    if (options.verbose && (branch === 'eq_login_10_per_day' || branch === 'post_cutoff_fallback')) {
      console.log(
        chalk.gray(
          `[${branch}] user=${row.user_id} n=${backdatedIndices.length} ` +
          `created=${formatUtc(row.created_at)} -> [${formatUtc(mtimes[0])} .. ${formatUtc(mtimes[mtimes.length - 1])}]`
        )
      );
    }
  }

  console.log(chalk.bold('\nSmearing Rule Breakdown:'));
  const branchTable = [['Branch', 'Users', 'Smeared Favorites']];
  let totalUsersSmeared = 0;
  let totalFavsSmeared = 0;
  for (const [branch, stat] of Array.from(branchStats.entries()).sort((a, b) => b[1].favs - a[1].favs)) {
    branchTable.push([branch, stat.users, stat.favs]);
    totalUsersSmeared += stat.users;
    totalFavsSmeared += stat.favs;
  }
  branchTable.push([chalk.bold('Total'), chalk.bold(totalUsersSmeared), chalk.bold(totalFavsSmeared)]);
  console.log(table(branchTable));

  const allMonths = Array.from(new Set([...beforeMonths.keys(), ...afterMonths.keys()]))
    .filter(m => m <= '2024-08')
    .sort();

  console.log(chalk.bold('Monthly Favorites Added (Pacific Time, through 2024-08):'));
  const monthTable = [['Month', 'Before', 'After', 'Delta']];
  for (const m of allMonths) {
    const b = beforeMonths.get(m) || 0;
    const a = afterMonths.get(m) || 0;
    const delta = a - b;
    const deltaStr = delta > 0 ? chalk.green(`+${delta}`) : delta < 0 ? chalk.red(`${delta}`) : chalk.gray('0');
    monthTable.push([m, b, a, deltaStr]);
  }
  console.log(table(monthTable));

  console.log(chalk.bold('Integrity Checks:'));
  console.log(`  Total favorites preserved: ${totalFavoritesBefore} -> ${totalFavoritesAfter}`);
  console.log(`  Remaining at ${BACKDATED_MTIME}: ${remainingBackdated}`);
  if (totalFavsSmeared > 0) {
    console.log(`  Synthetic mtime range: ${formatUtc(minSmeared)} .. ${formatUtc(maxSmeared)}`);
  }

  if (options.dryRun) {
    db.close();
    console.log(chalk.cyan('\n[DRY RUN] No files were modified.'));
    return;
  }

  if (updates.length === 0) {
    db.close();
    console.log(chalk.yellow('\nNo backdated favorites found to smear. Database left unchanged.'));
    return;
  }

  if (fs.existsSync(backupPath)) {
    console.log(chalk.yellow(`\nBackup already exists at ${backupPath}; preserving existing unsmeared backup.`));
  } else {
    console.log(chalk.blue(`\nBacking up unsmeared database to ${backupPath}...`));
    await db.backup(backupPath);
    console.log(chalk.green(`✓ Created unsmeared backup at ${backupPath}`));
  }

  const updateStmt = db.prepare('UPDATE playlists SET items = ? WHERE rowid = ?');
  const applyTx = db.transaction(() => {
    for (const u of updates) {
      updateStmt.run(u.itemsJson, u.rowid);
    }
  });
  applyTx();
  db.close();

  console.log(chalk.green(`✓ Updated ${updates.length} favorites playlists (${totalFavsSmeared} favorites) in ${dbPath}`));

  if (options.cacheClear) {
    clearDashboardCache(cacheDbPath);
  }

  console.log(chalk.gray('\nNote: If the local server is already running, restart it or open /api/dashboard/stats?refresh=1 to clear its in-memory LRU cache.'));
}

main();
