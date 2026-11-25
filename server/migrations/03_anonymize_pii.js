#!/usr/bin/env node
const path = require('path');
const { Command } = require('commander');
const Database = require('better-sqlite3');
const chalk = require('chalk');
const { anonymizeIp } = require('../utils/anonymize-ip');

require('dotenv-flow').config({ path: path.resolve(__dirname, '..') });

const program = new Command();
program
  .name('03_anonymize_pii')
  .description('Drop unused profile PII columns from users and HMAC-hash existing playbacks.ip_address values.')
  .option('-d, --dry-run', 'Preview changes without modifying the database', false)
  .option('--db <path>', 'Path to users.db', path.resolve(__dirname, '../users.db'))
  .parse(process.argv);

const options = program.opts();
const secret = process.env.IP_HASH_SECRET;

if (!secret) {
  console.error(chalk.red('Error: IP_HASH_SECRET environment variable is required.'));
  process.exit(1);
}

const dbPath = path.resolve(options.db);
const db = new Database(dbPath, {
  fileMustExist: true,
  readonly: options.dryRun,
});

const PII_COLUMNS = ['email', 'display_name', 'photo_url'];
const RAW_IP_PREDICATE = "ip_address IS NOT NULL AND (instr(ip_address, '.') > 0 OR instr(ip_address, ':') > 0)";

const existingColumns = db.pragma('table_info(users)').map(col => col.name);
const colsToDrop = PII_COLUMNS.filter(col => existingColumns.includes(col));
const { rawIpRows } = db
  .prepare(`SELECT COUNT(*) AS rawIpRows FROM playbacks WHERE ${RAW_IP_PREDICATE}`)
  .get();

if (options.dryRun) {
  console.log(chalk.cyan(`[DRY RUN] Target DB: ${dbPath}`));
  console.log(chalk.cyan(`[DRY RUN] Playback rows with raw IPs to hash: ${rawIpRows}`));
  console.log(chalk.cyan(`[DRY RUN] User PII columns to drop: ${colsToDrop.length ? colsToDrop.join(', ') : '(none)'}`));
  db.close();
  process.exit(0);
}

console.log(`Target DB: ${dbPath}`);
console.log(`Hashing ${rawIpRows} playback rows and dropping ${colsToDrop.length} user PII columns...`);

const hashCache = new Map();
db.function('anonymize_ip', { deterministic: true }, (ip) => {
  if (!ip) return null;
  let hashed = hashCache.get(ip);
  if (!hashed) {
    hashed = anonymizeIp(ip, secret);
    hashCache.set(ip, hashed);
  }
  return hashed;
});

const migrate = db.transaction(() => {
  let hashedRows = 0;
  if (rawIpRows > 0) {
    const info = db
      .prepare(`UPDATE playbacks SET ip_address = anonymize_ip(ip_address) WHERE ${RAW_IP_PREDICATE}`)
      .run();
    hashedRows = info.changes;
  }

  if (colsToDrop.length > 0) {
    db.exec('DROP INDEX IF EXISTS idx_users_email;');
    for (const col of colsToDrop) {
      db.exec(`ALTER TABLE users DROP COLUMN ${col};`);
    }
  }

  return { hashedRows, distinctIpsHashed: hashCache.size };
});

const { hashedRows, distinctIpsHashed } = migrate();
console.log(chalk.green(`Transaction committed: ${hashedRows} playback rows hashed (${distinctIpsHashed} distinct IPs).`));
if (colsToDrop.length > 0) {
  console.log(chalk.green(`Dropped users columns: ${colsToDrop.join(', ')}`));
}

console.log('Checkpointing WAL and running VACUUM to purge deleted PII bytes...');
db.pragma('wal_checkpoint(TRUNCATE)');
db.exec('VACUUM;');
db.pragma('wal_checkpoint(TRUNCATE)');
db.close();
console.log(chalk.green('Done.'));
