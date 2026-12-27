import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // The limit leaves room for a busy computer: a few tests take seconds even alone.
    // Everything on PostgreSQL, and everything that uses the database once more on SQLite.
    projects: [
      {
        test: {
          name: 'postgres',
          include: ['tests/**/*.test.ts'],
          globalSetup: './tests/postgres.ts',
          testTimeout: 20_000,
        },
      },
      {
        test: {
          name: 'sqlite',
          include: ['tests/{integration,security}/**/*.test.ts'],
          globalSetup: './tests/sqlite.ts',
          testTimeout: 20_000,
        },
      },
    ],
    coverage: {
      include: ['src/**/*.ts'],
      exclude: ['src/server.ts', 'src/migrate.ts', 'src/extractors/pdf.worker.ts'],
      reporter: ['text-summary', 'text'],
    },
  },
});
