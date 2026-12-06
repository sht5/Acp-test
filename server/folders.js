// Folder suggestions, a minimal directory browser, and file search for
// @-mentions.

import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileP = promisify(execFile);
const HOME = os.homedir();

const COMMON_ROOTS = [
  "projects", "Projects", "code", "Code", "dev", "Dev", "src", "repos", "git",
  "workspace", "Workspace", "work", "Developer", "Documents/GitHub", "github",
];

async function isDir(p) {
  try {
    return (await fs.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

async function exists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

export function expandHome(p) {
  if (!p) return p;
  if (p === "~") return HOME;
  if (p.startsWith("~/")) return path.join(HOME, p.slice(2));
  return p;
}

export function prettyPath(p) {
  return p && p.startsWith(HOME) ? "~" + p.slice(HOME.length) : p;
}

/**
 * Suggestions, best first:
 *  1. folders you opened recently in this app
 *  2. folders you've used with Claude Code (from its stored sessions), by usage
 *  3. git repos inside common code roots (~/projects, ~/code, ...)
 */
export async function suggestFolders({ recents = [], sessions = [] }) {
  const seen = new Set();
  const out = [];
  const add = async (p, reason, extra = {}) => {
    if (!p || seen.has(p)) return;
    seen.add(p);
    if (!(await isDir(p))) return;
    out.push({ path: p, label: prettyPath(p), name: path.basename(p) || p, reason, ...extra });
  };

  for (const r of recents) await add(r, "recent");

  const byCwd = new Map();
  for (const s of sessions) {
    if (!s.cwd) continue;
    const e = byCwd.get(s.cwd) ?? { count: 0, last: "" };
    e.count++;
    if (String(s.updatedAt ?? "") > e.last) e.last = String(s.updatedAt ?? "");
    byCwd.set(s.cwd, e);
  }
  const ranked = [...byCwd].sort((a, b) => b[1].count - a[1].count || b[1].last.localeCompare(a[1].last));
  for (const [cwd, e] of ranked.slice(0, 15)) {
    await add(cwd, "claude", { sessions: e.count, lastUsed: e.last });
  }

  const repos = [];
  for (const rel of COMMON_ROOTS) {
    const root = path.join(HOME, rel);
    if (!(await isDir(root))) continue;
    let entries = [];
    try {
      entries = await fs.readdir(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith(".")) continue;
      const p = path.join(root, e.name);
      if (await exists(path.join(p, ".git"))) {
        let mtime = 0;
        try {
          mtime = (await fs.stat(p)).mtimeMs;
        } catch {}
        repos.push({ p, mtime });
      }
    }
  }
  repos.sort((a, b) => b.mtime - a.mtime);
  for (const r of repos.slice(0, 15)) await add(r.p, "repo");

  // Always offer home as a last resort.
  await add(HOME, "home");
  return out;
}

/** List subdirectories of a folder, for the in-app folder browser. */
export async function browse(dir) {
  const abs = path.resolve(expandHome(dir || HOME));
  const entries = await fs.readdir(abs, { withFileTypes: true });
  const dirs = entries
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));
  return {
    path: abs,
    label: prettyPath(abs),
    parent: path.dirname(abs) !== abs ? path.dirname(abs) : null,
    isRepo: await exists(path.join(abs, ".git")),
    dirs,
  };
}

const fileCache = new Map(); // cwd -> {at, files}
const IGNORED = new Set(["node_modules", ".git", "dist", "build", ".next", "target", "__pycache__", ".venv", "venv"]);

async function walk(root, limit = 5000) {
  const files = [];
  const queue = [""];
  while (queue.length && files.length < limit) {
    const rel = queue.shift();
    let entries;
    try {
      entries = await fs.readdir(path.join(root, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (IGNORED.has(e.name) || e.name.startsWith(".")) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) queue.push(r);
      else files.push(r);
    }
  }
  return files;
}

async function listFiles(cwd) {
  const cached = fileCache.get(cwd);
  if (cached && Date.now() - cached.at < 15000) return cached.files;
  let files;
  try {
    const { stdout } = await execFileP(
      "git",
      ["ls-files", "--cached", "--others", "--exclude-standard"],
      { cwd, maxBuffer: 32 * 1024 * 1024 },
    );
    files = stdout.split("\n").filter(Boolean);
  } catch {
    files = await walk(cwd);
  }
  fileCache.set(cwd, { at: Date.now(), files });
  return files;
}

/** Fuzzy-ish file search for @-mentions. */
export async function searchFiles(cwd, query, limit = 30) {
  const files = await listFiles(cwd);
  const q = (query || "").toLowerCase();
  if (!q) return files.slice(0, limit);
  const scored = [];
  for (const f of files) {
    const lower = f.toLowerCase();
    const base = lower.slice(lower.lastIndexOf("/") + 1);
    let score = -1;
    if (base.startsWith(q)) score = 0;
    else if (base.includes(q)) score = 1;
    else if (lower.includes(q)) score = 2;
    if (score >= 0) scored.push([score, f.length, f]);
    if (scored.length > 2000) break;
  }
  scored.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return scored.slice(0, limit).map((s) => s[2]);
}
