import { loadEnv } from '../src/config/env.ts';
import { isEnabled, SOURCES } from '../src/config/sources.ts';

try {
  const env = loadEnv(process.env);
  console.log('Configuration is valid.');
  for (const s of SOURCES) {
    console.log(`  ${s.id}: ${isEnabled(s, env) ? 'enabled' : 'disabled'} (${s.permission})`);
  }
} catch (err) {
  console.error((err as Error).message);
  process.exitCode = 1;
}
