import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, rename, rm, access } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnvFile } from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';

const REPO = 'cchughiefe-art/jumia-whatsapp-bot';
export const allowedPath = p => /^(package(?:-lock)?\.json|auto-update\.mjs|(?:src|test)\/[A-Za-z0-9_./-]+\.js)$/.test(p) && !p.split('/').some(x => !x || x === '..' || x === '.');
export const gitBlobHash = bytes => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
export async function github(path, token, fetcher = fetch) {
  if (!/^\/(commits\/main|git\/trees\/[a-f0-9]{40}\?recursive=1|git\/blobs\/[a-f0-9]{40})$/.test(path)) throw Error('Invalid update endpoint');
  const r = await fetcher(`https://api.github.com/repos/${REPO}${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'Jumia-Bot-Updater' }, redirect: 'error', signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw Error(`GitHub update check returned HTTP ${r.status}`);
  return r.json();
}
export async function stageRelease(root, commit, token, fetcher = fetch, run = runCommand) {
  if (!/^[a-f0-9]{40}$/.test(commit.sha) || !/^[a-f0-9]{40}$/.test(commit.commit?.tree?.sha || '')) throw Error('Invalid commit metadata');
  const releases = join(root, '.updates'); await mkdir(releases, { recursive: true, mode: 0o700 });
  const target = join(releases, commit.sha), temp = target + '.staging';
  // A complete directory is reusable after process restart, but incomplete staging is never run.
  if (existsSync(join(target, '.ready'))) return target;
  await rm(temp, { recursive: true, force: true }); await mkdir(temp, { mode: 0o700 });
  try {
    const tree = await github(`/git/trees/${commit.commit.tree.sha}?recursive=1`, token, fetcher);
    if (tree.truncated || !Array.isArray(tree.tree)) throw Error('Incomplete repository tree');
    const entries = tree.tree.filter(x => allowedPath(x.path));
    if (entries.length > 150 || !['package.json','package-lock.json','src/main.js'].every(p => entries.some(x => x.path === p))) throw Error('Release missing required files or exceeds size limit');
    for (const e of entries) {
      if (e.type !== 'blob' || e.mode !== '100644' || !/^[a-f0-9]{40}$/.test(e.sha) || e.size > 2000000) throw Error('Unsupported update file');
      const blob = await github(`/git/blobs/${e.sha}`, token, fetcher);
      if (blob.encoding !== 'base64') throw Error('Unsupported blob encoding');
      const bytes = Buffer.from(blob.content, 'base64');
      if (bytes.length > 2000000 || gitBlobHash(bytes) !== e.sha) throw Error('Update file integrity check failed');
      const dest = join(temp, e.path); await mkdir(dirname(dest), { recursive: true }); await writeFile(dest, bytes, { mode: 0o600 });
    }
    const pkg = JSON.parse(await readFile(join(temp, 'package.json'), 'utf8'));
    if (pkg.type !== 'module') throw Error('Unsupported package format');
    await run('npm', ['ci','--omit=dev','--no-audit','--no-fund'], temp);
    for (const entry of entries.filter(x => x.path.endsWith('.js'))) await run(process.execPath, ['--check', entry.path], temp);
    if (!entries.some(entry => entry.path.startsWith('test/'))) throw Error('Release has no verification suite');
    await run(process.execPath, ['--test'], temp);
    await writeFile(join(temp, '.ready'), commit.sha);
    await rm(target, { recursive: true, force: true }); await rename(temp, target);
    return target;
  } catch (e) { await rm(temp, { recursive: true, force: true }); throw e; }
}
function runCommand(command, args, cwd) {
  return new Promise((accept, reject) => {
    const env = Object.fromEntries(['PATH','HOME','TMPDIR','TEMP','SystemRoot'].filter(key => process.env[key]).map(key => [key, process.env[key]]));
    const p = spawn(command, args, { cwd, env, stdio: 'inherit', shell: false });
    const timeout = setTimeout(() => { p.kill('SIGKILL'); reject(Error('Update installation timed out')); }, 180000);
    p.once('error', e => { clearTimeout(timeout); reject(e); });
    p.once('exit', code => { clearTimeout(timeout); code === 0 ? accept() : reject(Error(`Update preparation failed (${code})`)); });
  });
}
export async function main() {
  const root = dirname(fileURLToPath(import.meta.url)); process.chdir(root);
  try { loadEnvFile(join(root, '.env')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const token = process.env.GITHUB_UPDATE_TOKEN;
  if (!token) throw Error('Set GITHUB_UPDATE_TOKEN in .env to a fine-grained token with Contents: Read-only for this repository.');
  const seconds = Number(process.env.AUTO_UPDATE_SECONDS || 300);
  if (!Number.isInteger(seconds) || seconds < 60 || seconds > 86400) throw Error('AUTO_UPDATE_SECONDS must be 60–86400');
  const stateFile = join(root, '.updates', 'state.json');
  await mkdir(dirname(stateFile), { recursive: true, mode: 0o700 });
  let state = {}; try { state = JSON.parse(await readFile(stateFile, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const releasePath = sha => /^[a-f0-9]{40}$/.test(sha || '') ? join(root, '.updates', sha) : root;
  let current = state.current && existsSync(join(releasePath(state.current), '.ready')) ? state.current : null;
  let child, stopped = false, switching = false, timer;
  const persist = async () => { await writeFile(stateFile + '.tmp', JSON.stringify(state), { mode: 0o600 }); await rename(stateFile + '.tmp', stateFile); };
  const stopChild = async () => {
    const p = child; if (!p || p.exitCode !== null || p.signalCode) return;
    await new Promise(done => {
      const kill = setTimeout(() => p.kill('SIGKILL'), 90000);
      p.once('exit', () => { clearTimeout(kill); done(); }); p.kill('SIGTERM');
    });
  };
  const launch = sha => {
    const { GITHUB_UPDATE_TOKEN: hidden, ...env } = process.env;
    env.DATA_DIR = resolve(root, env.DATA_DIR || './data');
    child = spawn(process.execPath, [join(releasePath(sha), 'src/main.js')], { cwd: root, env, stdio: 'inherit' });
    child.on('error', () => console.error('Bot process could not start'));
  };
  const check = async () => {
    if (stopped || switching) return;
    switching = true;
    try {
      const commit = await github('/commits/main', token);
      if (commit.sha === current || commit.sha === state.failed) return;
      console.log('GitHub change found; preparing', commit.sha.slice(0, 12));
      await stageRelease(root, commit, token);
      if (stopped) return;
      await stopChild();
      const previous = current; launch(commit.sha);
      // Reject a release that crashes at startup. This is not a full integration health test.
      const candidate = child;
      const survived = await new Promise(done => {
        const watch = setTimeout(() => { candidate.removeListener('exit', crashed); done(true); }, 30000);
        const crashed = () => { clearTimeout(watch); done(false); };
        candidate.once('exit', crashed);
        candidate.once('error', crashed);
      });
      if (stopped) return;
      if (!survived) {
        state.failed = commit.sha; await persist(); console.error('New release crashed; restoring previous version'); launch(previous);
      } else {
        current = commit.sha; state.current = current; state.failed = null; await persist(); console.log('UPDATE COMPLETE:', current.slice(0,12));
      }
    } catch (e) { console.error('Update deferred:', e.message); }
    finally { switching = false; }
  };
  const shutdown = async () => { if (stopped) return; stopped = true; clearInterval(timer); await stopChild(); process.exit(0); };
  process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
  launch(current);
  console.log(`GitHub automatic updates enabled; checking every ${seconds} seconds.`);
  await check();
  timer = setInterval(async () => {
    await check();
    if (!stopped && !switching && child && (child.exitCode !== null || child.signalCode)) { console.error('Bot exited; restarting last installed release'); launch(current); }
  }, seconds * 1000);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();

