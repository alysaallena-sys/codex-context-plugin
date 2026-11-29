// Exercise the packaged MCP server. All data and policy changes belong to one disposable home.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, linkSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve, basename } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const { values } = parseArgs({ options: { plugin: { type: "string" } } });
const plugin = realpathSync(values.plugin || fileURLToPath(new URL("../plugins/context/", import.meta.url)));
const root = mkdtempSync(join(realpathSync(tmpdir()), "codex-context-test-"));
const home = join(root, ".codex");
const sessions = join(home, "sessions", "2026", "11", "01");
const project = join(root, "fixture-project");
const privateProject = join(root, "restricted-project");
const id = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
const filename = (tid) => join(sessions, "rollout-2026-11-01T01-02-03-" + tid + ".jsonl");
const file = filename(id);
const sibling = filename(other);
const pointer = join(home, "context-scope.json");
const policy = join(root, "controller-config.json");
const registry = join(root, "registry.json");
const audit = join(root, "io.jsonl");
const pendingRegistry = join(root, "revoke-on-open.json");
const writeJson = (p, v) => writeFileSync(p, JSON.stringify(v), { mode: 0o600 });
const canary = "SYNTHETIC_PRIVATE_BODY_DO_NOT_RETURN";
const client = new Client({ name: "scope-regression", version: "1" });
let db;
let checks = 0;

function fixture(tid, count) {
  return [
    { type: "session_meta", payload: { id: tid, cwd: project, source: "cli", base_instructions: "Fixture system instructions." } },
    { type: "response_item", payload: { type: "message", role: "developer", content: [{ type: "input_text", text: "<plugins_instructions>fixture</plugins_instructions>" }] } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: canary }] } },
    { type: "event_msg", payload: { type: "token_count", info: { model_context_window: 4096, last_token_usage: { input_tokens: count } } } },
  ].map(x => JSON.stringify(x) + "\n").join("");
}

const record = {
  id, project_id: "p", cwd: project, kind: "codex", host_id: "local", title: "Synthetic test",
  protected: false, scope_status: "verified_nonprotected", memory_policy: "task_state_only",
};
const projectRecord = { id: "p", path: project, title: "Fixture", protected: false, scope_status: "verified_nonprotected" };
const defaultDenials = { thread_ids: [], project_ids: [], cwd_roots: [privateProject], title_patterns: ["sensitive fixture"] };
function setPolicy(denials = defaultDenials) {
  writeJson(policy, { require_verified_scope: true, registry_path: registry, protected: denials });
}
function setRegistry(threads = [record], projects = [projectRecord]) {
  writeJson(registry, { threads, projects });
}

// The child patch observes attempts before the operation. A denial must not even try to
// open a transcript. SQLite opens are native; these checks specifically cover JSONL I/O.
const preload = `
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const { syncBuiltinESMExports } = require('node:module');
const { resolve, sep } = require('node:path');
const { fileURLToPath } = require('node:url');
const log = fs.appendFileSync.bind(fs);
const exists = fs.existsSync.bind(fs);
const home = process.env.CODEX_HOME;
const trees = ['sessions','archived_sessions'].map(n=>resolve(home,n));
function observe(api, p) {
  if (p instanceof URL) p = fileURLToPath(p);
  if (Buffer.isBuffer(p)) p = p.toString();
  if (typeof p !== 'string') return;
  const absolute = resolve(p);
  if (!trees.some(t=>absolute===t || absolute.startsWith(t+sep))) return;
  log(process.env.TEST_AUDIT, JSON.stringify([api,absolute])+'\\n');
}
function wrap(obj, name) {
  if (typeof obj[name] !== 'function') return;
  const original = obj[name];
  obj[name] = function (p,...rest) {
    observe(name,p);
    const result = original.call(this,p,...rest);
    if (obj === fsp && name === 'open' && p === process.env.TEST_FILE && exists(process.env.TEST_REVOKE)) {
      return result.then(fd => { fs.renameSync(process.env.TEST_REVOKE, process.env.TEST_REGISTRY); return fd; });
    }
    return result;
  };
}
for (const api of ['open','openSync','readFile','readFileSync','createReadStream','readdir','readdirSync','opendir','opendirSync','glob','globSync','watch','watchFile','realpath','realpathSync','writeFile','writeFileSync','appendFile','appendFileSync','unlink','unlinkSync','rename','renameSync']) wrap(fs,api);
for (const api of ['open','readFile','readdir','opendir','glob','watch','realpath','writeFile','appendFile','unlink','rename']) wrap(fsp,api);
syncBuiltinESMExports();
`;

function ioEvents() {
  return readFileSync(audit, "utf8").split("\n").filter(Boolean).map(JSON.parse);
}
async function check(name, { tool = "context.inspect", meta = { threadId: id }, args = {}, outcome = "skipped" } = {}) {
  writeFileSync(audit, "");
  const response = await client.callTool({ name: tool, arguments: args, _meta: meta });
  const events = ioEvents();
  if (outcome === "ready") {
    assert.equal(response.isError || false, false, name);
    assert.equal(response.structuredContent?.status, "ready", name + ": " + JSON.stringify(response.content));
    assert.equal(response.structuredContent.inputTokens, 573, name);
    assert.equal(response.structuredContent.contextWindow, 4096, name);
    assert.ok(events.some(([api, p]) => api === "open" && p === file), name);
    assert.ok(events.every(([api, p]) => ["open", "openSync", "readFile", "readFileSync", "createReadStream"].includes(api) && p === file), name + ": " + JSON.stringify(events));
  } else {
    if (outcome === "invalid") assert.equal(response.isError, true, name);
    else {
      assert.deepEqual(response.structuredContent, { status: "skipped", view: tool === "context.inspect" ? "inline" : "panel" }, name);
      assert.deepEqual(response.content, [{ type: "text", text: "Context inspection skipped." }], name);
    }
    if (outcome === "withheld") {
      assert.ok(events.some(([api, p]) => api === "open" && p === file), name + ": test did not reach the authorized descriptor");
      assert.ok(events.every(([api,p]) => api === "open" && p === file), name + ": unexpected session I/O");
    } else {
      assert.deepEqual(events, [], name + ": attempted session I/O");
    }
  }
  assert.equal(JSON.stringify(response).includes(canary), false, name);
  checks++;
}

try {
  for (const p of [sessions, project, privateProject]) mkdirSync(p, { recursive: true, mode: 0o700 });
  mkdirSync(join(home, "archived_sessions"), { mode: 0o700 });
  writeFileSync(file, fixture(id, 573), { mode: 0o600 });
  writeFileSync(sibling, fixture(other, 9999), { mode: 0o600 });
  writeFileSync(join(home, "archived_sessions", basename(sibling)), fixture(other, 9998), { mode: 0o600 });
  writeJson(pointer, { controllerConfig: policy });
  setPolicy();
  setRegistry();
  db = new DatabaseSync(join(home, "state_5.sqlite"));
  db.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, project_id TEXT, name TEXT, model TEXT,
    rollout_path TEXT, archived INTEGER DEFAULT 0, memory_mode TEXT DEFAULT 'enabled', thread_source TEXT DEFAULT 'user',
    source TEXT DEFAULT 'cli', attached_thread_parent_id TEXT);
    CREATE TABLE thread_spawn_edges (child_thread_id TEXT);`);
  const insert = db.prepare("INSERT INTO threads (id,cwd,project_id,name,model,rollout_path) VALUES (?,?,?,?,?,?)");
  for (const tid of [id, other]) insert.run(tid, project, "p", "Synthetic", "test-model", filename(tid));
  const patch = join(root, "observe.cjs");
  writeFileSync(patch, preload, { mode: 0o600 });
  writeFileSync(audit, "", { mode: 0o600 });

  const manifest = JSON.parse(readFileSync(join(plugin, ".mcp.json"), "utf8"));
  const [server] = Object.values(manifest.mcpServers);
  assert.equal(Object.keys(manifest.mcpServers).length, 1);
  assert.equal(server.command, "node");
  const transport = new StdioClientTransport({
    command: process.execPath, args: ["--require", patch, ...server.args],
    cwd: resolve(plugin, server.cwd || "."), stderr: "pipe",
    env: { HOME: root, CODEX_HOME: home, CODEX_THREAD_ID: id, TEST_AUDIT: audit,
      TEST_FILE: file, TEST_REGISTRY: registry, TEST_REVOKE: pendingRegistry },
  });
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(t=>t.name).sort(), ["context.inspect","context.panel","context.refresh"]);
  const panel = tools.find(t => t.name === "context.panel");
  assert.deepEqual(panel._meta["openai/ui"].entrypoints, [{ type: "thread" }]);
  const resource = await client.readResource({ uri: panel._meta.ui.resourceUri });
  assert.match(resource.contents[0].mimeType, /text\/html/);
  assert.deepEqual(ioEvents(), [], "session I/O during initialization, discovery or resource load");
  for (const tool of tools) await check(tool.name, { tool: tool.name, outcome: "ready" });
  await check("desktop aliases agree", { meta: { threadId: id, thread_id: id }, outcome: "ready" });
  for (const [label, metadata] of Object.entries({
    missing: {}, conflicting: { threadId: id, thread_id: other }, aliasOnly: { thread_id: id }, invalid: { threadId: "../" + id },
    unregistered: { threadId: other }, rootSessionOnly: { sessionId: id },
  })) await check(label, { meta: metadata });
  for (const tool of tools) await check("argument cannot select thread: " + tool.name, { tool: tool.name, args: { threadId: other }, outcome: "invalid" });
  for (const [label, denials] of [
    ["denied thread", { thread_ids: [id] }], ["denied project", { project_ids: ["p"] }],
    ["denied root", { cwd_roots: [project] }], ["denied title", { title_patterns: ["SYNTHETIC"] }],
  ]) {
    setPolicy({ ...defaultDenials, ...denials });
    await check(label);
  }
  setPolicy();
  for (const [label, threads] of [
    ["unknown scope", [{ ...record, scope_status: "unverified" }]],
    ["protected registry flag", [{ ...record, protected: true }]], ["duplicate grant", [record, record]],
    ["no-memory grant", [{ ...record, memory_policy: "no_memory" }]], ["revoked grant", []],
  ]) {
    setRegistry(threads);
    await check(label);
  }
  setRegistry([record], [{ ...projectRecord, protected: true }]);
  await check("protected project registry flag");
  setRegistry();
  for (const [field, deniedValue, restoreValue] of [
    ["cwd", privateProject, project], ["archived", 1, 0], ["memory_mode", "disabled", "enabled"],
    ["name", "sensitive fixture", "Synthetic"], ["project_id", "different", "p"],
    ["attached_thread_parent_id", other, null], ["rollout_path", sibling, file],
    ["rollout_path", join(home, "archived_sessions", basename(file)), file],
  ]) {
    const update = db.prepare("UPDATE threads SET " + field + "=? WHERE id=?");
    update.run(deniedValue, id);
    await check("live " + field);
    update.run(restoreValue, id);
  }
  db.prepare("INSERT INTO thread_spawn_edges VALUES (?)").run(id);
  await check("subagent");
  db.exec("DELETE FROM thread_spawn_edges");
  for (const link of [symlinkSync, linkSync]) {
    const saved = file + ".saved";
    renameSync(file, saved);
    link(sibling, file);
    await check(link === linkSync ? "hardlink" : "symlink");
    unlinkSync(file);
    renameSync(saved, file);
  }
  const savedDir = sessions + ".saved";
  renameSync(sessions, savedDir);
  symlinkSync(savedDir, sessions);
  await check("symlinked ancestor");
  unlinkSync(sessions);
  renameSync(savedDir, sessions);
  await check("restored grant", { outcome: "ready" });
  // The configured file is eligible when it opens. Withhold even the numerical result
  // if the owner revokes the grant before the server releases it.
  writeJson(pendingRegistry, { threads: [], projects: [projectRecord] });
  await check("withdrawal during reading", { outcome: "withheld" });
  await check("refresh after revocation", { tool: "context.refresh" });
  setRegistry();
  writeFileSync(file, fixture(other, 9999));
  await check("file header identity mismatch", { outcome: "withheld" });
  const forked = fixture(id, 573).replace('"source":"cli"', '"source":"cli","forked_from_id":"' + other + '"');
  writeFileSync(file, forked);
  await check("copied parent history in fork", { outcome: "withheld" });
  console.log(`PASS: ${checks} scoped MCP calls, initialization and sidebar resource. Synthetic data only.`);
} finally {
  try { await client.close(); } finally {
    try { db?.close(); } finally { rmSync(root, { recursive: true, force: true }); }
  }
}
