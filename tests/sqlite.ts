import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestProject } from 'vitest/node';

/** The same tests as for PostgreSQL, each on a file of its own. */
export default function setup(project: TestProject) {
  const dir = mkdtempSync(join(tmpdir(), 'extract-sqlite-'));
  project.provide('databaseUrl', `sqlite:${dir}`);
  return () => rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
