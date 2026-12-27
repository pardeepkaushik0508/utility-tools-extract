import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Everything on PostgreSQL, and everything that uses the database once more on SQLite.
    projects: [
      {
        test: {
          name: 'postgres',
          include: ['tests/**/*.test.ts'],
          globalSetup: './tests/postgres.ts',
        },
      },
      {
        test: {
          name: 'sqlite',
          include: ['tests/{integration,security}/**/*.test.ts'],
          globalSetup: './tests/sqlite.ts',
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
