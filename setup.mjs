import { spawn } from 'node:child_process';
import { chdir } from 'node:process';
import { fileURLToPath } from 'node:url';

chdir(fileURLToPath(new URL('.', import.meta.url)));
if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('Select Node 24 in Startup settings.');
console.log('Installing dependencies from package-lock.json. Please wait.');
const child = spawn('npm', ['ci', '--omit=dev', '--no-audit', '--no-fund'], { stdio: 'inherit', shell: false });
child.once('error', error => { console.error('Could not launch npm:', error.message); process.exitCode = 1; });
child.once('exit', code => {
  if (code !== 0) { console.error('Installation failed. Check the messages above.'); process.exitCode = code || 1; return; }
  console.log('SETUP COMPLETE. Stop the server, configure .env, then change STARTUP FILE to start.mjs.');
  // Keep the panel from treating a successful one-time setup as a crash loop.
  setInterval(() => {}, 60000);
});
