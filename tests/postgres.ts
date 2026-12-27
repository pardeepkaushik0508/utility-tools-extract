import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    databaseUrl: string;
  }
}

/** Newest installed PostgreSQL server programs, or PG_BIN. */
function findBin(): string {
  if (process.env.PG_BIN) return process.env.PG_BIN;
  const name = process.platform === 'win32' ? 'initdb.exe' : 'initdb';
  for (const root of ['C:/Program Files/PostgreSQL', '/usr/lib/postgresql', '/opt/homebrew/opt']) {
    if (!existsSync(root)) continue;
    const found = readdirSync(root)
      .sort((a, b) => parseInt(b.replace(/\D/g, '')) - parseInt(a.replace(/\D/g, '')))
      .map((v) => join(root, v, 'bin'))
      .find((dir) => existsSync(join(dir, name)));
    if (found) return found;
  }
  throw new Error('Tests need PostgreSQL: install it, or set PG_BIN or TEST_DATABASE_URL.');
}

const freePort = () =>
  new Promise<number>((resolve) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });

/** A throwaway server in a temporary folder, unless TEST_DATABASE_URL names one to use. */
export default async function setup(project: TestProject) {
  if (process.env.TEST_DATABASE_URL) {
    project.provide('databaseUrl', process.env.TEST_DATABASE_URL);
    return;
  }
  const bin = findBin();
  const dir = mkdtempSync(join(tmpdir(), 'extract-pg-'));
  const data = join(dir, 'data');
  const port = await freePort();
  const run = (program: string, ...args: string[]) =>
    execFileSync(join(bin, program), args, { stdio: 'ignore' });
  run(
    'initdb',
    '-D',
    data,
    '-U',
    'postgres',
    '-A',
    'trust',
    '-E',
    'UTF8',
    '--no-sync',
    '--locale=C',
  );
  writeFileSync(
    join(data, 'postgresql.auto.conf'),
    `listen_addresses = '127.0.0.1'\nport = ${port}\nmax_connections = 300\nfsync = off\n` +
      `synchronous_commit = off\nfull_page_writes = off\nunix_socket_directories = ''\n`,
  );
  run('pg_ctl', '-D', data, '-w', '-l', join(dir, 'log'), 'start');
  project.provide('databaseUrl', `postgresql://postgres@127.0.0.1:${port}/postgres`);
  return () => {
    run('pg_ctl', '-D', data, '-m', 'immediate', '-w', 'stop');
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  };
}
