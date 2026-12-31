// Writes wrangler.toml from wrangler.toml.example using build variables, so no account-specific
// id lives in the repo. Workers Builds: build command `node scripts/gen-wrangler.mjs`,
// build variables WORKER_NAME, D1_DATABASE_NAME, D1_DATABASE_ID.
import { readFileSync, writeFileSync } from 'node:fs';

const need = (k) => {
  const v = process.env[k];
  if (!v || !/^[A-Za-z0-9_-]{1,64}$/.test(v)) { console.error(`missing or invalid build variable ${k}`); process.exit(1); }
  return v;
};
const name = need('WORKER_NAME');
const dbName = need('D1_DATABASE_NAME');
const dbId = need('D1_DATABASE_ID');
const out = readFileSync(new URL('../wrangler.toml.example', import.meta.url), 'utf8')
  .replace(/^name = ".*"$/m, `name = "${name}"`)
  .replace(/^database_name = ".*"$/m, `database_name = "${dbName}"`)
  .replace(/^database_id = ".*"$/m, `database_id = "${dbId}"`);
writeFileSync(new URL('../wrangler.toml', import.meta.url), out);
console.log(`wrangler.toml written for ${name}`);
