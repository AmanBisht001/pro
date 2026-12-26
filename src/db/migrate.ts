import fs from 'node:fs/promises';
import path from 'node:path';
import { logger } from '../config/logger';
import { closePool, pool, withTransaction } from './pool';

const MIGRATIONS_DIR = path.resolve(process.cwd(), 'migrations');

export async function runMigrations(): Promise<string[]> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  const entries = await fs.readdir(MIGRATIONS_DIR);
  const files = entries.filter((name) => name.endsWith('.sql')).sort();

  const existingResult = await pool.query<{ filename: string }>(
    'SELECT filename FROM schema_migrations ORDER BY filename ASC'
  );
  const appliedSet = new Set(existingResult.rows.map((row) => row.filename));
  const newlyApplied: string[] = [];

  for (const filename of files) {
    if (appliedSet.has(filename)) {
      logger.info({ filename }, 'Migration already applied; skipping');
      continue;
    }

    const fullPath = path.join(MIGRATIONS_DIR, filename);
    const sql = await fs.readFile(fullPath, 'utf8');

    await withTransaction(async (client) => {
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [filename]);
    });

    newlyApplied.push(filename);
    logger.info({ filename }, 'Applied migration');
  }

  return newlyApplied;
}

if (require.main === module) {
  runMigrations()
    .then(async (applied) => {
      logger.info({ appliedCount: applied.length, applied }, 'Migrations complete');
      console.log(
        applied.length === 0
          ? 'Migrations up to date (0 applied).'
          : `Applied migrations (${applied.length}): ${applied.join(', ')}`
      );
      await closePool();
    })
    .catch(async (err) => {
      logger.error({ err }, 'Migration failed');
      console.error('Migration failed:', err instanceof Error ? err.message : err);
      await closePool();
      process.exit(1);
    });
}
