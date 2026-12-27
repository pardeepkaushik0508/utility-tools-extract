import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    globalSetup: './tests/postgres.ts',
    coverage: {
      include: ['src/**/*.ts'],
      exclude: ['src/server.ts', 'src/migrate.ts', 'src/extractors/pdf.worker.ts'],
      reporter: ['text-summary', 'text'],
    },
  },
});
