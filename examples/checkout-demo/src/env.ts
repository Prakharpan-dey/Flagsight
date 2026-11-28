import { existsSync } from 'node:fs';
import { join } from 'node:path';

/** Loads the repo-root .env written by `npm run bootstrap` (existing environment variables win). */
const path = join(__dirname, '..', '..', '..', '.env');
if (existsSync(path)) process.loadEnvFile(path);

export function need(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set. Run \`npm run bootstrap\` first (it writes .env).`);
  return value;
}
