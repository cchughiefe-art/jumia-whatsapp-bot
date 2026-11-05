import { chdir, loadEnvFile } from 'node:process';
import { fileURLToPath } from 'node:url';
chdir(fileURLToPath(new URL('.', import.meta.url)));
try { loadEnvFile('.env'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
await import('./src/main.js');
