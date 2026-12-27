import { createPool, migrate } from './services/database.ts';

const url = process.env.DATABASE_URL;
if (!url) {
  process.stderr.write('DATABASE_URL is required.\n');
  process.exit(1);
}
const pool = createPool(url, { error: () => {} });
try {
  const applied = await migrate(pool);
  process.stdout.write(applied.length ? `Applied: ${applied.join(', ')}\n` : 'Up to date.\n');
} catch (err) {
  // The message only: a connection error object can carry the connection settings.
  process.stderr.write(`Migration failed: ${(err as Error).message}\n`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
