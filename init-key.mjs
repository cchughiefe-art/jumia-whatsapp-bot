import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, chmodSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { chdir, loadEnvFile } from 'node:process';
import { fileURLToPath } from 'node:url';

chdir(dirname(fileURLToPath(import.meta.url)));
if (!existsSync('.env')) throw new Error('Create .env from .env.example and fill in your settings first.');
loadEnvFile('.env');
const text = readFileSync('.env', 'utf8');
const matches = [...text.matchAll(/^\s*(?:export\s+)?DATA_KEY\s*=.*$/gm)];
if (matches.length > 1) throw new Error('More than one DATA_KEY line found. Keep only one and retry.');
const current = process.env.DATA_KEY || '';
if (Buffer.from(current, 'base64').length === 32) {
  console.log('A valid DATA_KEY already exists. It has been preserved.');
} else {
  const db = resolve(process.env.DATA_DIR || './data', 'bot.db');
  if (existsSync(db) && statSync(db).size > 0) throw new Error('Existing database found. Restore its original DATA_KEY; generating a replacement would lose access to encrypted sessions.');
  const line = 'DATA_KEY=' + randomBytes(32).toString('base64');
  const updated = matches.length ? text.replace(/^\s*(?:export\s+)?DATA_KEY\s*=.*$/m, line) : text + '\n' + line + '\n';
  writeFileSync('.env', updated, { mode: 0o600 });
  chmodSync('.env', 0o600);
  console.log('DATA_KEY generated and saved privately in .env. Existing settings preserved.');
}
console.log('KEY SETUP COMPLETE. Stop the server and change STARTUP FILE back to start.mjs.');
setInterval(() => {}, 60000);
