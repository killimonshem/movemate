import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';

const directory = new URL('../neon/migrations/', import.meta.url);
const dryRun = process.argv.includes('--dry-run');
const verify = process.argv.includes('--verify');

async function listMigrations() {
  const files = (await readdir(directory, { withFileTypes: true }))
    .filter(entry => entry.isFile() && entry.name.endsWith('.sql'))
    .map(entry => entry.name).sort();
  return Promise.all(files.map(async filename => {
    // Git checks out SQL with platform-native line endings. Hash the repository's LF form.
    const sql = (await readFile(new URL(filename, directory), 'utf8')).replace(/\r\n/g, '\n');
    const sha256 = createHash('sha256').update(sql).digest('hex');
    return { filename, sql, sha256 };
  }));
}

async function apply(client, { filename, sql, sha256 }) {
  // Keep the file's BEGIN and delay its final COMMIT until its checksum is recorded.
  if (!/^(?:\s|--[^\n]*(?:\n|$))*begin\s*;/i.test(sql) || !/\bcommit\s*;\s*$/i.test(sql)) {
    throw new Error(filename + ' must be wrapped in BEGIN and COMMIT.');
  }
  try {
    await client.query(sql.replace(/\bcommit\s*;\s*$/i, ''));
    await client.query('insert into public.schema_migrations (filename, sha256) values ($1, $2)', [filename, sha256]);
    await client.query('commit');
    console.log('[APPLIED] ' + filename);
  } catch (error) {
    await client.query('rollback');
    throw new Error(`${filename}: ${error.message}`);
  }
}

async function main() {
  if (process.argv.slice(2).some(arg => !['--dry-run', '--verify'].includes(arg)) || (dryRun && verify)) {
    throw new Error('Usage: node scripts/migrate.mjs [--dry-run | --verify]');
  }
  const migrations = await listMigrations();
  const connectionString = process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL;
  if (!connectionString) {
    if (!dryRun) throw new Error('Set DATABASE_URL_UNPOOLED or DATABASE_URL.');
    for (const { filename } of migrations) console.log('[PENDING] ' + filename);
    return;
  }
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    const applying = !dryRun && !verify;
    if (applying) {
      // Session lock serializes simultaneous deploys. Disconnect releases it even after a failure.
      await client.query("select pg_advisory_lock(hashtextextended('movemate.schema_migrations', 0))");
      await client.query(`create table if not exists public.schema_migrations (
        filename text primary key, sha256 text not null, applied_at timestamptz not null default now()
      )`);
    }
    const { rows: [table] } = await client.query("select to_regclass('public.schema_migrations') as ledger");
    const applied = table.ledger
      ? (await client.query('select filename, sha256 from public.schema_migrations order by filename')).rows : [];
    const checksums = new Map(applied.map(row => [row.filename, row.sha256]));
    const pending = [];
    let drift = false;
    for (const migration of migrations) {
      const { filename, sha256 } = migration;
      if (!checksums.has(filename)) {
        pending.push(migration);
        console.log('[PENDING] ' + filename);
      } else if (checksums.get(filename) !== sha256) {
        console.log('[MODIFIED] ' + filename);
        drift = true;
      } else {
        console.log('[OK] ' + filename);
      }
      checksums.delete(filename);
    }
    for (const filename of checksums.keys()) {
      console.log('[FILE MISSING] ' + filename);
      drift = true;
    }
    if (drift) throw new Error('Migration history differs from the files in this checkout.');
    if (verify && pending.length) throw new Error('Unapplied migrations found.');
    if (applying) for (const migration of pending) await apply(client, migration);
  } finally {
    await client.end();
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
