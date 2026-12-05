#!/usr/bin/env node

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { Command } = require('commander');
const chalk = require('chalk');
const { SOURCES } = require(
  fs.existsSync(path.resolve(__dirname, '../server/sources.js')) ? '../server/sources' : '../sources'
);

const DEFAULT_CATALOG_DB = path.resolve(__dirname, '../server/catalog.db');
const DEFAULT_CATALOG_DIR = path.resolve(__dirname, '../catalog');
const DEFAULT_OLD_CATALOG_DB = path.resolve(__dirname, '../server/catalog-old');
const DEFAULT_USERS_DB = path.resolve(__dirname, '../server/users.db');
const DEFAULT_MAP_OUT = path.resolve(__dirname, '../server/orphan-recovery-map.json');

const RATE_PAIRS = [
  [0x411A, 0x4E20], // 16666, 20000 (standard NSF / FamiTracker)
  [0x411A, 0x4E1D], // 16666, 19997
  [0x40FF, 0x4E1D], // 16639, 19997
  [0x40FF, 0x4E20],
  [0x411A, 0x0000],
  [0x40FF, 0x0000],
  [0x4119, 0x4E20],
  [0x0000, 0x0000],
];

const QMARK = Buffer.from('<?>');

function parseNsfe(buf) {
  if (!buf || buf.length < 4 || buf.toString('ascii', 0, 4) !== 'NSFE') return null;
  let off = 4;
  const chunks = {};
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32LE(off);
    const id = buf.toString('ascii', off + 4, off + 8);
    off += 8;
    if (id === 'NEND') break;
    if (off + len > buf.length) break;
    chunks[id] = buf.subarray(off, off + len);
    off += len;
  }
  return chunks;
}

/**
 * Reconstructs candidate original 128-byte NSF headers + raw DATA chunk from an NSFE buffer,
 * returning truncated SHA-256 base64url[:8] song_id candidates.
 */
function reconstructNsfSha256Candidates(buf) {
  const chunks = parseNsfe(buf);
  if (!chunks || !chunks.INFO || !chunks.DATA || chunks.INFO.length < 6) return [];

  const info = chunks.INFO;
  let title = Buffer.alloc(0);
  let artist = Buffer.alloc(0);
  let copyright = Buffer.alloc(0);

  if (chunks.auth) {
    const parts = [];
    let s = 0;
    for (let i = 0; i < chunks.auth.length; i++) {
      if (chunks.auth[i] === 0) {
        parts.push(chunks.auth.subarray(s, i));
        s = i + 1;
      }
    }
    if (s < chunks.auth.length) parts.push(chunks.auth.subarray(s));
    title = parts[0] || Buffer.alloc(0);
    artist = parts[1] || Buffer.alloc(0);
    copyright = parts[2] || Buffer.alloc(0);
  }

  const ratePairs = [];
  if (chunks.RATE && chunks.RATE.length >= 2) {
    const ntsc = chunks.RATE.readUInt16LE(0);
    const pal = chunks.RATE.length >= 4 ? chunks.RATE.readUInt16LE(2) : 0x4E20;
    ratePairs.push([ntsc, pal], [ntsc, 0x4E1D], [ntsc, 0x0000]);
  }
  ratePairs.push(...RATE_PAIRS);

  const base = Buffer.alloc(128 + chunks.DATA.length);
  base.write('NESM\x1a', 0, 'latin1');
  base[5] = 1;
  base[6] = info.length > 8 ? info[8] : 1;
  base.writeUInt16LE(info.readUInt16LE(0), 8);
  base.writeUInt16LE(info.readUInt16LE(2), 10);
  base.writeUInt16LE(info.readUInt16LE(4), 12);
  if (chunks.BANK) chunks.BANK.subarray(0, 8).copy(base, 0x70);
  base[0x7A] = info.length > 6 ? info[6] : 0;
  base[0x7B] = info.length > 7 ? info[7] : 0;
  chunks.DATA.copy(base, 128);

  const authVariants = [[title, artist, copyright]];
  if (title.length === 0 || artist.length === 0 || copyright.length === 0) {
    authVariants.push([
      title.length ? title : QMARK,
      artist.length ? artist : QMARK,
      copyright.length ? copyright : QMARK,
    ]);
  }

  const rawStart = info.length > 9 ? info[9] : 0;
  const startCandidates = rawStart === 0 ? [1] : [rawStart, rawStart + 1];

  const seen = new Set();
  for (const [t, a, cp] of authVariants) {
    base.fill(0, 0x0E, 0x6E);
    t.subarray(0, 32).copy(base, 0x0E);
    a.subarray(0, 32).copy(base, 0x2E);
    cp.subarray(0, 32).copy(base, 0x4E);
    for (const startSong of startCandidates) {
      base[7] = startSong;
      for (const [ntsc, pal] of ratePairs) {
        base.writeUInt16LE(ntsc, 0x6E);
        base.writeUInt16LE(pal, 0x78);
        seen.add(crypto.createHash('sha256').update(base).digest().toString('base64url').substring(0, 8));
      }
    }
  }

  return [...seen];
}

function normVgmSegment(s) {
  return String(s || '').toLowerCase().replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function buildCatalogPathIndex(db) {
  const liveById = new Map();
  const liveByPath = new Map();
  const liveByPathLower = new Map();
  const famicompoByDirNum = new Map();
  const vgmByGameTrack = new Map();
  const vgmAmbiguous = new Set();

  for (const r of db.prepare('SELECT song_id, path, extension, source_id FROM music').iterate()) {
    if (!liveById.has(r.song_id)) liveById.set(r.song_id, r);
    liveByPath.set(r.path, r);
    liveByPathLower.set(r.path.toLowerCase(), r);

    if (r.source_id === SOURCES.LOCAL && r.path.startsWith('Famicompo/')) {
      const slash = r.path.lastIndexOf('/');
      const dir = r.path.slice(0, slash);
      const file = r.path.slice(slash + 1);
      const m = file.match(/^(\d{3})\s+-/);
      if (m) {
        const key = `${dir}|${m[1]}`;
        if (!famicompoByDirNum.has(key)) famicompoByDirNum.set(key, r);
      }
    }

    if (r.source_id === SOURCES.LOCAL && r.path.startsWith('VGM Rips/')) {
      const parts = r.path.split('/');
      const game = normVgmSegment(parts[parts.length - 2]);
      const file = normVgmSegment(parts[parts.length - 1]);
      for (const g of [game, game.replace(/\s*\([^)]*\)\s*$/, '').trim()]) {
        if (!g) continue;
        const key = `${g}|${file}`;
        if (vgmByGameTrack.has(key) && vgmByGameTrack.get(key).song_id !== r.song_id) {
          vgmAmbiguous.add(key);
        } else {
          vgmByGameTrack.set(key, r);
        }
      }
    }
  }

  for (const key of vgmAmbiguous) {
    vgmByGameTrack.delete(key);
  }

  return { liveById, liveByPath, liveByPathLower, famicompoByDirNum, vgmByGameTrack };
}

function lookupPath(candidate, index) {
  for (const form of [candidate, candidate.normalize('NFC'), candidate.normalize('NFD')]) {
    if (index.liveByPath.has(form)) return index.liveByPath.get(form);
    const lower = form.toLowerCase();
    if (index.liveByPathLower.has(lower)) return index.liveByPathLower.get(lower);
  }
  return null;
}

function expandPathAliases(rawPath) {
  const clean = String(rawPath || '').replace(/^\/+/, '');
  const variants = [clean];
  if (clean.startsWith('Ubiktune/')) {
    variants.push('Contemporary/' + clean.slice('Ubiktune/'.length));
  }
  if (clean.startsWith('Contemporary/Virt/')) {
    variants.push('Contemporary/Virt (Jake Kaufman)/' + clean.slice('Contemporary/Virt/'.length));
  }
  if (clean.startsWith('Famicompo/pico2014/')) {
    variants.push('Famicompo/pico1 (2014)/' + clean.slice('Famicompo/pico2014/'.length));
  }
  return variants;
}

/**
 * Resolves an orphaned catalog path to a live catalog row according to enabled recovery layers.
 */
function resolveOrphanPath(rawPath, index, { includeFamicompo = true, includeVgm = false } = {}) {
  if (!rawPath) return null;
  const variants = expandPathAliases(rawPath);

  // Layer 2: .nsf -> .nsfe path resolution (including Famicompo (NSFE) & folder aliases)
  for (const p of variants) {
    if (/\.nsf$/i.test(p)) {
      const asNsfe = p.replace(/\.nsf$/i, '.nsfe');
      const hit = lookupPath(asNsfe, index);
      if (hit) return { row: hit, layer: 'nsf_to_nsfe_path' };

      if (p.startsWith('Famicompo/')) {
        const fNsfe = 'Famicompo (NSFE)/' + asNsfe.slice('Famicompo/'.length);
        const fHit = lookupPath(fNsfe, index);
        if (fHit) return { row: fHit, layer: 'nsf_to_nsfe_path' };
      }
    }
  }

  // Layer 3: Famicompo NSF in-place header patches & EntryXXX -> XXX - <Title>.nsf renames
  if (includeFamicompo) {
    for (const p of variants) {
      if (/\.nsf$/i.test(p)) {
        const exactHit = lookupPath(p, index);
        if (exactHit) return { row: exactHit, layer: 'famicompo_patch_path' };

        const m = p.match(/^(Famicompo\/.+)\/Entry(\d{3})\.nsf$/i);
        if (m) {
          const renamed = index.famicompoByDirNum.get(`${m[1]}|${m[2]}`);
          if (renamed) return { row: renamed, layer: 'famicompo_entry_rename' };
        }
      }
    }
  }

  // Layer 4 (optional): VGM Rips folder reorganization
  if (includeVgm) {
    const clean = variants[0];
    if (clean.startsWith('VGM Rips/')) {
      const parts = clean.split('/');
      const game = normVgmSegment(parts[parts.length - 2]);
      const file = normVgmSegment(parts[parts.length - 1]);
      for (const g of [game, game.replace(/\s*\([^)]*\)\s*$/, '').trim()]) {
        if (!g) continue;
        const vHit = index.vgmByGameTrack.get(`${g}|${file}`);
        if (vHit) return { row: vHit, layer: 'vgm_rips_move' };
      }
    }
  }

  return null;
}

function main() {
  const program = new Command();
  program
    .name('build-orphan-recovery-map')
    .description('Build old_song_id -> new_song_id recovery map for orphaned .nsf -> .nsfe (and Famicompo) tracks.')
    .option('--catalog-db <path>', 'Path to live catalog.db', DEFAULT_CATALOG_DB)
    .option('--catalog-dir <path>', 'Path to local catalog root', DEFAULT_CATALOG_DIR)
    .option('--old-catalog-db <path>', 'Optional pre-patch catalog snapshot (catalog-old)', DEFAULT_OLD_CATALOG_DB)
    .option('--users-db <path>', 'Optional users.db for favorite-path discovery and audit counts', DEFAULT_USERS_DB)
    .option('--out <path>', 'Output JSON path for recovery map', DEFAULT_MAP_OUT)
    .option('--no-famicompo', 'Disable Layer 3 (Famicompo NSF patch/rename recovery)')
    .option('--include-vgm', 'Enable Layer 4 (VGM Rips folder reorganization recovery)', false)
    .option('-d, --dryrun', 'Audit and report counts without writing the map file', false)
    .parse(process.argv);

  const options = program.opts();
  const catalogDbPath = path.resolve(options.catalogDb);
  const catalogDir = path.resolve(options.catalogDir);
  const oldCatalogDbPath = options.oldCatalogDb ? path.resolve(options.oldCatalogDb) : null;
  const usersDbPath = options.usersDb ? path.resolve(options.usersDb) : null;
  const outPath = path.resolve(options.out);

  const includeFamicompo = Boolean(options.famicompo);
  const includeVgm = Boolean(options.includeVgm);

  const t0 = Date.now();
  const catalogDb = new Database(catalogDbPath, { readonly: true });
  const index = buildCatalogPathIndex(catalogDb);

  // Collect orphaned IDs & paths from users.db (if present) for Layer 2/3 path discovery and audit reporting
  const orphanPbCounts = new Map();
  const orphanFavItems = [];
  const favPathsByOldId = new Map();

  if (usersDbPath && fs.existsSync(usersDbPath)) {
    const usersDb = new Database(usersDbPath, { readonly: true });
    for (const r of usersDb.prepare('SELECT song_id, COUNT(*) AS c FROM playbacks GROUP BY song_id').iterate()) {
      if (!index.liveById.has(r.song_id)) {
        orphanPbCounts.set(r.song_id, r.c);
      }
    }
    for (const r of usersDb.prepare("SELECT items FROM playlists WHERE type = 'favorites'").iterate()) {
      for (const item of JSON.parse(r.items || '[]')) {
        if (item.songId && !index.liveById.has(item.songId)) {
          orphanFavItems.push(item);
          if (item.path) {
            if (!favPathsByOldId.has(item.songId)) favPathsByOldId.set(item.songId, new Set());
            favPathsByOldId.get(item.songId).add(item.path);
          }
        }
      }
    }
    usersDb.close();
  }

  const bySongId = Object.create(null);
  const layerMapCounts = {};

  function record(oldId, row, layer) {
    if (!oldId || index.liveById.has(oldId)) return false;
    if (Object.prototype.hasOwnProperty.call(bySongId, oldId)) return false;
    bySongId[oldId] = { songId: row.song_id, path: row.path, layer };
    layerMapCounts[layer] = (layerMapCounts[layer] || 0) + 1;
    return true;
  }

  // Layer 1: Cryptographic NSFE -> NSF SHA-256 reconstruction across ALL local .nsfe files
  const nsfeRows = catalogDb.prepare(
    "SELECT path, song_id FROM music WHERE source_id = ? AND extension = 'nsfe'"
  ).all(SOURCES.LOCAL);
  console.log(chalk.cyan(`Scanning ${nsfeRows.length.toLocaleString()} local .nsfe files for cryptographic NSF SHA-256 reconstruction...`));

  let nsfeScanned = 0;
  for (const row of nsfeRows) {
    const fullPath = path.join(catalogDir, row.path);
    if (!fs.existsSync(fullPath)) continue;
    nsfeScanned++;
    const buf = fs.readFileSync(fullPath);
    for (const candidateOldId of reconstructNsfSha256Candidates(buf)) {
      record(candidateOldId, row, 'nsfe_crypto');
    }
  }

  // Layer 2 & 3 (via favorites stored paths)
  for (const [oldId, paths] of favPathsByOldId) {
    if (Object.prototype.hasOwnProperty.call(bySongId, oldId)) continue;
    for (const oldPath of paths) {
      const hit = resolveOrphanPath(oldPath, index, { includeFamicompo, includeVgm });
      if (hit) {
        record(oldId, hit.row, hit.layer);
        break;
      }
    }
  }

  // Layer 2, 3 & 4 (via catalog-old snapshot)
  if (oldCatalogDbPath && fs.existsSync(oldCatalogDbPath)) {
    const oldCatDb = new Database(oldCatalogDbPath, { readonly: true });
    for (const row of oldCatDb.prepare('SELECT song_id, path FROM music').iterate()) {
      if (index.liveById.has(row.song_id)) continue;
      if (Object.prototype.hasOwnProperty.call(bySongId, row.song_id)) continue;
      const hit = resolveOrphanPath(row.path, index, { includeFamicompo, includeVgm });
      if (hit) {
        record(row.song_id, hit.row, hit.layer);
      }
    }
    oldCatDb.close();
  }

  catalogDb.close();

  // Audit against users.db
  let pbTotalOrphan = 0;
  let pbRecovered = 0;
  const pbByLayer = {};
  for (const [oldId, count] of orphanPbCounts) {
    pbTotalOrphan += count;
    const entry = bySongId[oldId];
    if (entry) {
      pbRecovered += count;
      pbByLayer[entry.layer] = (pbByLayer[entry.layer] || 0) + count;
    }
  }

  let favRecovered = 0;
  const favByLayer = {};
  for (const item of orphanFavItems) {
    const entry = bySongId[item.songId];
    if (entry) {
      favRecovered++;
      favByLayer[entry.layer] = (favByLayer[entry.layer] || 0) + 1;
    }
  }

  const totalEntries = Object.keys(bySongId).length;
  console.log(chalk.gray('───────────────────────────────────────────────────'));
  console.log(`NSFE files scanned:     ${chalk.white(nsfeScanned.toLocaleString())}`);
  console.log(`Layers enabled:         ${chalk.white(['nsfe_crypto', 'nsf_to_nsfe_path', ...(includeFamicompo ? ['famicompo'] : []), ...(includeVgm ? ['vgm_rips'] : [])].join(', '))}`);
  console.log(`Total map entries:      ${chalk.white(totalEntries.toLocaleString())}`);
  console.log(`  by layer:             ${chalk.gray(JSON.stringify(layerMapCounts))}`);
  if (orphanPbCounts.size > 0) {
    console.log(`Orphan playbacks hit:   ${chalk.green(pbRecovered.toLocaleString())} / ${pbTotalOrphan.toLocaleString()} (${((100 * pbRecovered) / pbTotalOrphan).toFixed(1)}%)`);
    console.log(`  by layer:             ${chalk.gray(JSON.stringify(pbByLayer))}`);
  }
  if (orphanFavItems.length > 0) {
    console.log(`Orphan favorites hit:   ${chalk.green(favRecovered.toLocaleString())} / ${orphanFavItems.length.toLocaleString()} (${((100 * favRecovered) / orphanFavItems.length).toFixed(1)}%)`);
    console.log(`  by layer:             ${chalk.gray(JSON.stringify(favByLayer))}`);
  }
  console.log(chalk.gray('───────────────────────────────────────────────────'));

  if (options.dryrun) {
    console.log(chalk.yellow(`Dry run complete in ${((Date.now() - t0) / 1000).toFixed(2)}s. No map written.`));
    process.exit(0);
  }

  const payload = {
    generatedAt: new Date().toISOString(),
    options: { includeFamicompo, includeVgm },
    layerMapCounts,
    bySongId,
  };
  fs.writeFileSync(outPath, JSON.stringify(payload), 'utf8');
  const sizeMb = (fs.statSync(outPath).size / (1024 * 1024)).toFixed(2);
  console.log(chalk.green(`Wrote recovery map to ${outPath} (${sizeMb} MB) in ${((Date.now() - t0) / 1000).toFixed(2)}s.`));
}

if (require.main === module) {
  main();
}

module.exports = {
  parseNsfe,
  reconstructNsfSha256Candidates,
  buildCatalogPathIndex,
  resolveOrphanPath,
};
