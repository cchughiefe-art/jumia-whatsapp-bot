import { DatabaseSync, backup } from "node:sqlite";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  readFile,
  writeFile,
  rename,
  rm,
  access,
  chmod,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnvFile } from "node:process";
import { setTimeout as delay } from "node:timers/promises";

const REPO = "cchughiefe-art/jumia-whatsapp-bot";
export const allowedPath = (p) =>
  /^(package(?:-lock)?\.json|release\.json|auto-update\.mjs|(?:src|test)\/[A-Za-z0-9_./-]+\.js)$/.test(
    p,
  ) && !p.split("/").some((x) => !x || x === ".." || x === ".");
export const gitBlobHash = (bytes) =>
  createHash("sha1")
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest("hex");
export async function github(path, token, fetcher = fetch) {
  if (
    !/^\/(commits\/main|git\/trees\/[a-f0-9]{40}\?recursive=1|git\/blobs\/[a-f0-9]{40})$/.test(
      path,
    )
  )
    throw Error("Invalid update endpoint");
  const r = await fetcher(`https://api.github.com/repos/${REPO}${path}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "Jumia-Bot-Updater",
    },
    redirect: "error",
    signal: AbortSignal.timeout(30000),
  });
  if (!r.ok) throw Error(`GitHub update check returned HTTP ${r.status}`);
  return r.json();
}
export async function stageRelease(
  root,
  commit,
  token,
  fetcher = fetch,
  run = runCommand,
) {
  if (
    !/^[a-f0-9]{40}$/.test(commit.sha) ||
    !/^[a-f0-9]{40}$/.test(commit.commit?.tree?.sha || "")
  )
    throw Error("Invalid commit metadata");
  const releases = join(root, ".updates");
  await mkdir(releases, { recursive: true, mode: 0o700 });
  const target = join(releases, commit.sha),
    temp = target + ".staging";
  // A complete directory is reusable after process restart, but incomplete staging is never run.
  if (
    existsSync(join(target, ".ready")) &&
    existsSync(join(target, "release.json"))
  )
    return target;
  await rm(temp, { recursive: true, force: true });
  await mkdir(temp, { mode: 0o700 });
  try {
    const tree = await github(
      `/git/trees/${commit.commit.tree.sha}?recursive=1`,
      token,
      fetcher,
    );
    if (tree.truncated || !Array.isArray(tree.tree))
      throw Error("Incomplete repository tree");
    const entries = tree.tree.filter((x) => allowedPath(x.path));
    if (
      entries.length > 150 ||
      !["package.json", "package-lock.json", "src/main.js"].every((p) =>
        entries.some((x) => x.path === p),
      )
    )
      throw Error("Release missing required files or exceeds size limit");
    for (const e of entries) {
      if (
        e.type !== "blob" ||
        e.mode !== "100644" ||
        !/^[a-f0-9]{40}$/.test(e.sha) ||
        e.size > 2000000
      )
        throw Error("Unsupported update file");
      const blob = await github(`/git/blobs/${e.sha}`, token, fetcher);
      if (blob.encoding !== "base64") throw Error("Unsupported blob encoding");
      const bytes = Buffer.from(blob.content, "base64");
      if (bytes.length > 2000000 || gitBlobHash(bytes) !== e.sha)
        throw Error("Update file integrity check failed");
      const dest = join(temp, e.path);
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, bytes, { mode: 0o600 });
    }
    const pkg = JSON.parse(await readFile(join(temp, "package.json"), "utf8"));
    if (pkg.type !== "module") throw Error("Unsupported package format");
    await run("npm", ["ci", "--omit=dev", "--no-audit", "--no-fund"], temp);
    for (const entry of entries.filter((x) => x.path.endsWith(".js")))
      await run(process.execPath, ["--check", entry.path], temp);
    if (!entries.some((entry) => entry.path.startsWith("test/")))
      throw Error("Release has no verification suite");
    await run(process.execPath, ["--test", "--test-concurrency=1"], temp);
    await writeFile(join(temp, ".ready"), commit.sha);
    await rm(target, { recursive: true, force: true });
    await rename(temp, target);
    return target;
  } catch (e) {
    await rm(temp, { recursive: true, force: true });
    throw e;
  }
}
function runCommand(command, args, cwd) {
  return new Promise((accept, reject) => {
    const env = Object.fromEntries(
      ["PATH", "HOME", "TMPDIR", "TEMP", "SystemRoot"]
        .filter((key) => process.env[key])
        .map((key) => [key, process.env[key]]),
    );
    const p = spawn(command, args, {
      cwd,
      env,
      stdio: "inherit",
      shell: false,
    });
    const timeout = setTimeout(() => {
      p.kill("SIGKILL");
      reject(Error("Update installation timed out"));
    }, 180000);
    p.once("error", (e) => {
      clearTimeout(timeout);
      reject(e);
    });
    p.once("exit", (code) => {
      clearTimeout(timeout);
      code === 0
        ? accept()
        : reject(Error(`Update preparation failed (${code})`));
    });
  });
}
export function compatibleRelease(manifest, schema) {
  return (
    manifest?.releaseProtocol === 1 &&
    Array.isArray(manifest.readSchemas) &&
    manifest.readSchemas.includes(schema)
  );
}
export async function candidateReady(url, sha, fetcher = fetch) {
  try {
    const response = await fetcher(url, {
      redirect: "error",
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) return false;
    const body = await response.json();
    return body.ok === true && body.release === sha;
  } catch {
    return false;
  }
}
async function waitForLease(root) {
  const path = resolve(root, process.env.DATA_DIR || "./data", "bot.db");
  if (!existsSync(path)) return;
  for (let attempt = 0; attempt < 2; attempt++) {
    const db = new DatabaseSync(path, { readOnly: true });
    let lease;
    try {
      lease = db.prepare("SELECT expires FROM lease WHERE id=1").get();
    } finally {
      db.close();
    }
    if (!lease || lease.expires <= Date.now()) return;
    if (attempt) throw Error("Another worker still holds the database lease");
    await delay(Math.min(60000, Math.max(0, lease.expires - Date.now() + 50)));
  }
}
async function databaseSchema(root) {
  const path = resolve(root, process.env.DATA_DIR || "./data", "bot.db");
  if (!existsSync(path)) return 1;
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    return database.prepare("PRAGMA user_version").get().user_version || 1;
  } finally {
    database.close();
  }
}
async function releaseCompatible(root, path) {
  try {
    return compatibleRelease(
      JSON.parse(await readFile(join(path, "release.json"), "utf8")),
      await databaseSchema(root),
    );
  } catch {
    return false;
  }
}
async function preReleaseBackup(root) {
  const path = resolve(root, process.env.DATA_DIR || "./data", "bot.db");
  if (!existsSync(path)) return;
  const destination = join(
    root,
    ".updates",
    "pre-release-" + Date.now() + ".db",
  );
  const source = new DatabaseSync(path, { readOnly: true });
  try {
    await backup(source, destination);
    await chmod(destination, 0o600);
  } finally {
    source.close();
  }
}
export async function main() {
  const root = dirname(fileURLToPath(import.meta.url));
  process.chdir(root);
  try {
    loadEnvFile(join(root, ".env"));
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  const token = process.env.GITHUB_UPDATE_TOKEN;
  if (!token)
    throw Error(
      "Set GITHUB_UPDATE_TOKEN in .env to a fine-grained token with Contents: Read-only for this repository.",
    );
  const seconds = Number(process.env.AUTO_UPDATE_SECONDS || 300);
  if (!Number.isInteger(seconds) || seconds < 60 || seconds > 86400)
    throw Error("AUTO_UPDATE_SECONDS must be 60–86400");
  const stateFile = join(root, ".updates", "state.json");
  await mkdir(dirname(stateFile), { recursive: true, mode: 0o700 });
  let state = {};
  try {
    state = JSON.parse(await readFile(stateFile, "utf8"));
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  const releasePath = (sha) =>
    /^[a-f0-9]{40}$/.test(sha || "") ? join(root, ".updates", sha) : root;
  let current =
    state.current && existsSync(join(releasePath(state.current), ".ready"))
      ? state.current
      : null;
  let child,
    stopped = false,
    switching = false,
    timer;
  const persist = async () => {
    await writeFile(stateFile + ".tmp", JSON.stringify(state), { mode: 0o600 });
    await rename(stateFile + ".tmp", stateFile);
  };
  const stopChild = async () => {
    const p = child;
    if (!p || p.exitCode !== null || p.signalCode) return;
    await new Promise((done) => {
      const kill = setTimeout(() => p.kill("SIGKILL"), 90000);
      p.once("exit", () => {
        clearTimeout(kill);
        done();
      });
      p.kill("SIGTERM");
    });
  };
  const launch = (sha) => {
    const { GITHUB_UPDATE_TOKEN: hidden, ...env } = process.env;
    env.DATA_DIR = resolve(root, env.DATA_DIR || "./data");
    env.APP_RELEASE_SHA = sha || "root";
    // This host has working IPv4 but no IPv6 route. Avoid short family-race
    // attempts dropping Telegram connections before its IPv4 handshake completes.
    child = spawn(process.execPath, ["--dns-result-order=ipv4first", "--no-network-family-autoselection", join(releasePath(sha), "src/main.js")], {
      cwd: root,
      env,
      stdio: "inherit",
    });
    child.on("error", () => console.error("Bot process could not start"));
    const launched = child;
    const readinessLog = setTimeout(async () => {
      if (child !== launched || launched.exitCode !== null || stopped) return;
      const ready = await candidateReady("http://127.0.0.1:" + Number(process.env.PORT || 3000) + "/readyz", sha || "root");
      console.log("Startup readiness:", ready ? "READY - Telegram polling, WhatsApp and order scan healthy" : "NOT READY - check service connection errors");
    }, 45000);
    readinessLog.unref();
  };
  const check = async () => {
    if (stopped || switching) return;
    switching = true;
    try {
      const commit = await github("/commits/main", token);
      if (
        (commit.sha === current &&
          child &&
          child.exitCode === null &&
          !child.signalCode) ||
        commit.sha === state.failed
      )
        return;
      console.log("GitHub change found; preparing", commit.sha.slice(0, 12));
      await stageRelease(root, commit, token);
      if (stopped) return;
      if (!(await releaseCompatible(root, releasePath(commit.sha))))
        throw Error("Release storage compatibility could not be verified");
      await stopChild();
      await waitForLease(root);
      await preReleaseBackup(root);
      const previous = current;
      launch(commit.sha);
      // Reject a release that crashes at startup. This is not a full integration health test.
      const candidate = child;
      let survived = await new Promise((done) => {
        const watch = setTimeout(() => {
          candidate.removeListener("exit", crashed);
          done(true);
        }, 30000);
        const crashed = () => {
          clearTimeout(watch);
          done(false);
        };
        candidate.once("exit", crashed);
        candidate.once("error", crashed);
      });
      if (stopped) return;
      if (survived) {
        const health =
          "http://127.0.0.1:" + Number(process.env.PORT || 3000) + "/readyz";
        survived = false;
        for (let attempt = 0; attempt < 30 && !stopped; attempt++) {
          if (await candidateReady(health, commit.sha)) {
            survived = true;
            break;
          }
          if (candidate.exitCode !== null) break;
          await delay(2000);
        }
      }
      if (!survived) {
        await stopChild();
        state.failed = commit.sha;
        await persist();
        console.error("New release crashed");
        if (await releaseCompatible(root, releasePath(previous)))
          launch(previous);
        else {
          console.error(
            "Rollback blocked: incompatible or unknown database reader. Restore requires operator reconciliation.",
          );
          stopped = true;
          clearInterval(timer);
          process.exitCode = 1;
        }
      } else {
        current = commit.sha;
        state.current = current;
        state.failed = null;
        await persist();
        console.log("UPDATE COMPLETE:", current.slice(0, 12));
      }
    } catch (e) {
      console.error("Update deferred:", e.message);
    } finally {
      switching = false;
    }
  };
  const shutdown = async () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    await stopChild();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  if (!current || (await releaseCompatible(root, releasePath(current)))) {
    await waitForLease(root);
    launch(current);
  } else
    console.error(
      "Stored release cannot read this database; waiting for a compatible update",
    );
  console.log(
    `GitHub automatic updates enabled; checking every ${seconds} seconds.`,
  );
  await check();
  if (stopped) return;
  timer = setInterval(async () => {
    await check();
    if (
      !stopped &&
      !switching &&
      child &&
      (child.exitCode !== null || child.signalCode)
    ) {
      console.error("Bot exited; restarting last installed release");
      launch(current);
    }
  }, seconds * 1000);
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  await main();
