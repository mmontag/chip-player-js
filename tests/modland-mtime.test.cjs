const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const {
  ensureModlandMtimeColumn,
  parseTarLine,
  parseTarMtimes,
  parseNginxDate,
  parseNginxDirectoryHtml,
  hydrateModlandMtimes,
} = require('../scripts/modland-mtime.js');
const { MODLAND_EXCLUDED_FORMATS } = require('../scripts/import-external.js');

test('parseTarLine parses standard file and directory lines with spaces and special chars', () => {
  const file = parseTarLine(
    '-rwxr-xr-x ohhdemgirls/ohhdemgirls 146528 2005-03-16 03:14 ftp.modland.com/pub/modules/Protracker/4-Mat/06-11-90 #crosswind.mod'
  );
  assert.deepEqual(file, {
    isDir: false,
    size: 146528,
    mtime: '2005-03-16T03:14:00.000Z',
    fullPath: 'ftp.modland.com/pub/modules/Protracker/4-Mat/06-11-90 #crosswind.mod',
  });

  const dir = parseTarLine(
    'drwxr-xr-x ohhdemgirls/ohhdemgirls      0 2014-06-16 15:53 ftp.modland.com/pub/modules/Protracker/'
  );
  assert.equal(dir.isDir, true);
});

test('parseTarMtimes handles exact matches, .ft -> .mod normalization, and ambiguous collisions', async () => {
  const tmpFile = path.join(os.tmpdir(), `modland-tar-test-${Date.now()}.txt`);
  fs.writeFileSync(tmpFile, [
    'drwxr-xr-x ohhdemgirls/ohhdemgirls      0 2014-06-16 11:09 ftp.modland.com/pub/modules/Fasttracker/',
    '-rwxr-xr-x ohhdemgirls/ohhdemgirls  19694 2005-03-08 00:00 ftp.modland.com/pub/modules/Fasttracker/4-Mat/bonus.ft',
    '-rwxr-xr-x ohhdemgirls/ohhdemgirls   2152 2007-06-14 00:00 ftp.modland.com/pub/modules/MDX/The Man I Love/mani03.mdx',
    '-rwxr-xr-x ohhdemgirls/ohhdemgirls   5000 2004-09-13 00:00 ftp.modland.com/pub/modules/Protracker/A/same.mod',
    '-rwxr-xr-x ohhdemgirls/ohhdemgirls   5000 2009-01-01 00:00 ftp.modland.com/pub/modules/Protracker/B/same.mod',
  ].join('\n'), 'utf8');

  try {
    const { exact, byFormatNameSize } = await parseTarMtimes(tmpFile);
    assert.equal(exact.get('MDX/The Man I Love/mani03.mdx').mtime, '2007-06-14T00:00:00.000Z');
    assert.equal(byFormatNameSize.get('Fasttracker\x00bonus.mod\x0019694'), '2005-03-08T00:00:00.000Z');
    assert.equal(byFormatNameSize.get('MDX\x00mani03.mdx\x002152'), '2007-06-14T00:00:00.000Z');
    // Different timestamps for same (format, filename, size) -> marked ambiguous (null)
    assert.equal(byFormatNameSize.get('Protracker\x00same.mod\x005000'), null);
  } finally {
    fs.unlinkSync(tmpFile);
  }
});

test('parseNginxDate and parseNginxDirectoryHtml extract decoded filenames and ISO timestamps', () => {
  assert.equal(parseNginxDate('2019-Aug-31 18:53'), '2019-08-31T18:53:00.000Z');
  assert.equal(parseNginxDate('2022-Dec-25 22:30'), '2022-12-25T22:30:00.000Z');
  assert.equal(parseNginxDate('-'), null);

  const html = `
    <tbody>
      <tr><td class="link"><a href="../">Parent directory/</a></td><td class="size">-</td><td class="date">-</td></tr>
      <tr><td class="link"><a href="subdir/" title="subdir">subdir/</a></td><td class="size">-</td><td class="date">2024-Apr-03 03:40</td></tr>
      <tr><td class="link"><a href="4-mat%27s%20madness%20%231.mod" title="4-mat's madness #1.mod">4-mat's madness #1.mod</a></td><td class="size">115838</td><td class="date">2019-Aug-31 18:53</td></tr>
      <tr><td class="link"><a href="100%25%20acid.xm" title="100% acid.xm">100% acid.xm</a></td><td class="size">88480</td><td class="date">2022-Dec-25 22:30</td></tr>
    </tbody>
  `;
  const parsed = parseNginxDirectoryHtml(html);
  assert.equal(parsed.size, 2);
  assert.equal(parsed.get("4-mat's madness #1.mod"), '2019-08-31T18:53:00.000Z');
  assert.equal(parsed.get('100% acid.xm'), '2022-12-25T22:30:00.000Z');
});

test('hydrateModlandMtimes backfills from tar and caches in modland.db', async () => {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE modules (
      id INTEGER PRIMARY KEY,
      path TEXT UNIQUE NOT NULL,
      filename TEXT NOT NULL,
      bytes INTEGER NOT NULL
    );
  `);
  ensureModlandMtimeColumn(db);
  ensureModlandMtimeColumn(db); // idempotent

  db.prepare('INSERT INTO modules (id, path, filename, bytes) VALUES (?, ?, ?, ?)').run(1, 'Fasttracker/4-Mat/bonus.mod', 'bonus.mod', 19694);
  db.prepare('INSERT INTO modules (id, path, filename, bytes) VALUES (?, ?, ?, ?)').run(2, 'Protracker/New/fresh.mod', 'fresh.mod', 1234);

  const tmpFile = path.join(os.tmpdir(), `modland-hydrate-test-${Date.now()}.txt`);
  fs.writeFileSync(tmpFile, '-rwxr-xr-x ohhdemgirls/ohhdemgirls 19694 2005-03-08 00:00 ftp.modland.com/pub/modules/Fasttracker/4-Mat/bonus.ft\n');

  try {
    const modules = [
      { id: 1, path: 'Fasttracker/4-Mat/bonus.mod', filename: 'bonus.mod', bytes: 19694, format_name: 'Fasttracker', mtime: null },
      { id: 2, path: 'Protracker/New/fresh.mod', filename: 'fresh.mod', bytes: 1234, format_name: 'Protracker', mtime: null },
    ];
    const stats = await hydrateModlandMtimes(db, modules, { tarPath: tmpFile, scrapeMtimes: false });
    assert.equal(stats.tarMovedCount, 1);
    assert.equal(stats.remainingMissing, 1);
    assert.equal(modules[0].mtime, '2005-03-08T00:00:00.000Z');
    assert.equal(modules[1].mtime, null);
    assert.equal(db.prepare('SELECT mtime FROM modules WHERE id = 1').pluck().get(), '2005-03-08T00:00:00.000Z');
  } finally {
    fs.unlinkSync(tmpFile);
    db.close();
  }
});

test('MODLAND_EXCLUDED_FORMATS contains all unsupported .mod variants and duplicated archives', () => {
  const expectedExcluded = [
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
    'Gameboy Sound Format',
    'Gameboy Sound System',
    'Nintendo Sound Format',
    'Nintendo SPC',
    'Ultra64 Sound Format',
    'V2',
    'Video Game Music',
    'Ad Lib',
  ];
  for (const name of expectedExcluded) {
    assert.ok(MODLAND_EXCLUDED_FORMATS.has(name), `Expected "${name}" to be excluded`);
  }
  for (const kept of ['Protracker', 'Fasttracker', 'Fasttracker 2', 'Impulsetracker', 'Screamtracker 3', 'MDX']) {
    assert.equal(MODLAND_EXCLUDED_FORMATS.has(kept), false, `Expected "${kept}" to be kept`);
  }
});
