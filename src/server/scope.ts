// The host owns the request metadata. No tool argument or "most recent" selector can grant access.
import { constants } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";

const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const uuidOnly = new RegExp("^" + uuid + "$");
const namePattern = new RegExp("^rollout-(\\d{4}-\\d{2}-\\d{2})T\\d{2}-\\d{2}-\\d{2}-(" + uuid + ")(?:_(" + uuid + "))?\\.jsonl$");
const permittedPolicies = ["task_state_and_verified_lessons", "task_state_only", "task_state_only_no_profile", "authorized_task_state_only"];
type Obj = Record<string, unknown>;
const object = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
const absolute = (v: unknown): v is string => typeof v === "string" && isAbsolute(v) && resolve(v) === v;
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every(x => typeof x === "string" && x.length > 0);
const folded = (s: string) => s.normalize("NFKC").toLowerCase();
function contains(root: string, candidate: string): boolean {
  const r = relative(root, candidate);
  return !isAbsolute(r) && r !== ".." && !r.startsWith(".." + sep);
}
function hostThread(meta: Obj | undefined): string | null {
  const id = meta?.threadId;
  return typeof id === "string" && uuidOnly.test(id) &&
    (!Object.hasOwn(meta!, "thread_id") || meta!.thread_id === id) ? id : null;
}

// Never resolve a symlink to discover what it points at (including project directories).
async function plainDirectory(path: string): Promise<boolean> {
  if (!absolute(path)) return false;
  if (dirname(path) !== path && !await plainDirectory(dirname(path))) return false;
  return (await lstat(path)).isDirectory();
}
async function checkedRead(path: string): Promise<FileHandle> {
  if (!absolute(path) || !await plainDirectory(dirname(path))) throw Error("Unavailable");
  const before = await lstat(path);
  if (!before.isFile() || before.nlink !== 1 || (process.getuid && before.uid !== process.getuid())) throw Error("Unavailable");
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const actual = await fd.stat();
    const after = await lstat(path);
    if (!await plainDirectory(dirname(path)) || !actual.isFile() || actual.nlink !== 1 ||
        actual.dev !== before.dev || actual.ino !== before.ino || actual.dev !== after.dev || actual.ino !== after.ino) throw Error("Unavailable");
    return fd;
  } catch (error) { await fd.close(); throw error; }
}
async function policyJson(path: string): Promise<Obj> {
  const f = await checkedRead(path);
  try {
    const stat = await f.stat();
    if (stat.size > 16 * 1024 * 1024 || (stat.mode & 0o022)) throw Error("Unavailable");
    const value: unknown = JSON.parse(await f.readFile("utf8"));
    if (!object(value)) throw Error("Unavailable");
    return value;
  } finally { await f.close(); }
}
type Grant = { cwd: string; project: string; denyTitles: string[]; deniedProjects: Set<string> };
async function grant(home: string, id: string): Promise<Grant | null> {
  const link = await policyJson(join(home, "context-scope.json"));
  if (!absolute(link.controllerConfig)) return null;
  const config = await policyJson(link.controllerConfig), deny = config.protected;
  if (config.require_verified_scope !== true || !absolute(config.registry_path) || !object(deny) ||
      !strings(deny.thread_ids) || !strings(deny.project_ids) || !strings(deny.cwd_roots) ||
      !deny.cwd_roots.every(absolute) || !strings(deny.title_patterns) || deny.thread_ids.includes(id)) return null;
  const registry = await policyJson(config.registry_path);
  if (!Array.isArray(registry.threads) || !Array.isArray(registry.projects) ||
      !registry.threads.every(object) || !registry.projects.every(object)) return null;
  const matches = registry.threads.filter(t => t.id === id);
  if (matches.length !== 1) return null;
  const t = matches[0];
  const cwd = t.cwd;
  if (t.protected !== false || t.scope_status !== "verified_nonprotected" ||
      t.host_id !== "local" || !["codex", "controller"].includes(String(t.kind)) ||
      !permittedPolicies.includes(String(t.memory_policy)) || t.parent_thread_id ||
      !absolute(cwd) || typeof t.project_id !== "string" || typeof t.title !== "string") return null;
  const pats = deny.title_patterns.map(folded);
  const deniedProjects = new Set(deny.project_ids);
  const deniedRoots = [...deny.cwd_roots];
  for (const p of registry.projects) {
    if (p.protected === true || deniedProjects.has(String(p.id))) {
      deniedProjects.add(String(p.id));
      if (!absolute(p.path)) return null;
      deniedRoots.push(p.path);
    }
  }
  if (deniedProjects.has(t.project_id)) return null;
  const ps = registry.projects.filter(p => p.id === t.project_id);
  if (ps.length !== 1) return null;
  const p = ps[0];
  if (p.protected !== false || p.scope_status !== "verified_nonprotected" || !absolute(p.path) || !contains(p.path, cwd)) return null;
  if (deniedRoots.some(root => contains(folded(root),folded(cwd))) ||
      [t.title, cwd, p.title].some(v => typeof v === "string" && pats.some(s => folded(v).includes(s)))) return null;
  if ((t.official_cwd && t.official_cwd !== t.cwd) || (t.official_host_id && t.official_host_id !== "local")) return null;
  return { cwd, project: t.project_id, denyTitles: pats, deniedProjects };
}
type ScopedThread = { id: string; model: string | null; cwd: string; input: FileHandle };
type Location = { file: string; model: string | null; cwd: string };
async function location(home: string, id: string): Promise<Location | null> {
  const g = await grant(home, id);
  if (!g) return null;
  const dbPath = join(home, "state_5.sqlite");
  const dbFile = await checkedRead(dbPath);
  try {
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      try { const side = await checkedRead(dbPath + suffix); await side.close(); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    const db = new DatabaseSync(dbPath, { readOnly: true, allowExtension: false });
    try {
      db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF");
      const row = db.prepare(`SELECT cwd,project_id,name,model,rollout_path FROM threads WHERE id=? AND archived=0 AND
        memory_mode='enabled' AND thread_source='user' AND source != 'exec' AND attached_thread_parent_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM thread_spawn_edges WHERE child_thread_id=?)`).get(id, id);
      if (!row || row.cwd !== g.cwd || row.project_id != null && (row.project_id !== g.project || g.deniedProjects.has(String(row.project_id))) ||
          typeof row.name === "string" && g.denyTitles.some(s => folded(String(row.name)).includes(s)) ||
          !absolute(row.rollout_path)) return null;
      const file = row.rollout_path, match = namePattern.exec(basename(file));
      if (!match || match[2] !== id || dirname(file) !== join(home, "sessions", ...match[1].split("-"))) return null;
      return { file, model: typeof row.model === "string" ? row.model : null, cwd: g.cwd };
    } finally { db.close(); }
  } finally { await dbFile.close(); }
}
export async function withCurrentThread<T>(meta: Obj | undefined, read: (thread: ScopedThread) => Promise<T>): Promise<T | null> {
  const id = hostThread(meta);
  if (!id) return null;
  try {
    const home = process.env.CODEX_HOME || join(homedir(), ".codex");
    const source = await location(home, id);
    if (!source || !await plainDirectory(source.cwd)) return null;
    const input = await checkedRead(source.file);
    try {
      const value = await read({ id, model: source.model, cwd: source.cwd, input });
      // Recheck live protection, project and file identity before releasing a result.
      const verified = await location(home, id);
      if (!verified || verified.file !== source.file || verified.cwd !== source.cwd) return null;
      const current = await lstat(source.file), opened = await input.stat();
      return current.dev === opened.dev && current.ino === opened.ino && opened.nlink === 1 ? value : null;
    } finally { await input.close(); }
  } catch { return null; }
}
