// Runs the real parser on synthetic JSONL and an anonymous file descriptor.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtemp, open, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { build } from "esbuild";

const dir = await mkdtemp(join(tmpdir(), "codex-context-metrics-"));
const threadId = "018f34ac-a576-70bc-aa71-e23ca36c0e1d";
const cwd = "/synthetic/approved";
let snapshot;
before(async () => {
  await build({ entryPoints: ["src/server/snapshot.ts", "src/server/o200k.ts"], bundle: true,
    outdir: dir, format: "esm", platform: "node", target: "node22" });
  await writeFile(join(dir, "package.json"), '{"type":"module"}');
  ({ contextSnapshot: snapshot } = await import(pathToFileURL(join(dir, "snapshot.js")).href));
});
after(async () => { await rm(dir, { recursive: true, force: true }); });

const header = (patch = {}) => ({ type: "session_meta", payload: { id: threadId, cwd, base_instructions: { text: "Synthetic system text." }, ...patch } });
const message = (role, text) => ({ type: "response_item", payload: { type: "message", role, content: [{ text }] } });
const usage = (count) => ({ type: "event_msg", payload: { type: "token_count", info: {
  model_context_window: 10000, total_token_usage: {total_tokens: 8000}, last_token_usage: { input_tokens: count, cached_input_tokens: 100, output_tokens: 12, reasoning_output_tokens: 7, total_tokens: count + 12 },
} } });
async function from(records, opts = {}) {
  const file = join(dir, randomUUID());
  await writeFile(file, records.map(JSON.stringify).join("\n") + "\n" + (opts.partialLine ?? ""));
  const input = await open(file, "r");
  try {
    // Removing the name proves that the metrics code cannot reopen this file or a segment.
    await unlink(file);
    const result = await snapshot("panel", { id: threadId, cwd, model: "synthetic", input });
    await input.stat(); // the caller owns descriptor lifetime
    return result;
  } finally { await input.close(); }
}

test("publishes measurements while omitting the thread prompt, input text, skill path and project cwd", async () => {
  const s = await from([header(), message("developer", "<skills_instructions>\n### Available skills\n- maths: SECRET DESCRIPTION (file: /secret/path)\n</skills_instructions>"),
    message("user", "# AGENTS.md instructions for /secret/project\n<INSTRUCTIONS>\nprivate rules\n</INSTRUCTIONS>"),
    message("user", "PRIVATE PROMPT"), usage(500), message("assistant", "A"), usage(640)], { partialLine: '{"type":"unfinished' });
  assert.equal(s.now.inputTokens, 640);
  assert.equal(s.start.inputTokens, 500);
  assert.equal(s.now.breakdownAvailable, true);
  assert.equal(s.contextWindow, 10000);
  assert.deepEqual(s.usage.last, {input: 640, cachedInput: 100, output: 12, reasoningOutput: 7, total: 652});
  assert.equal(s.usage.cumulative.total, 8000);
  assert.equal(s.usage.cumulative.cachedInput, null);
  assert(s.now.blocks.find(b => b.key === "skills")?.tokens > 0);
  assert(s.now.blocks.find(b => b.key === "agents")?.tokens > 0);
  assert(s.exactTokens);
  assert.doesNotMatch(JSON.stringify(s), /SECRET DESCRIPTION|\/secret\/|private rules|PRIVATE PROMPT|Synthetic system text/);
});

test("incomplete history only supplies totals and counts observed in this segment", async () => {
  const s = await from([header({ history_base: { thread_id: "unrelated", end_byte_offset: 400 } }), usage(1300)]);
  assert.equal(s.start, null);
  assert.equal(s.now.breakdownAvailable, false);
  assert.equal(s.now.inputTokens, 1300);
  assert.equal(s.now.blocks.length, 0);
  assert.equal(s.now.conversationTokens, 0);
  assert.doesNotMatch(JSON.stringify(s), /unrelated/);
});

test("rejects missing or mismatched headers, reconciled files with foreign identities, and inherited content", async () => {
  for (const records of [[usage(100)], [header({ id: "foreign" })], [header(), usage(100), header({ id: "foreign" })],
    [header({ cwd: undefined })], [header({ cwd: "/foreign" })], [header(), {type: "turn_context", payload: {cwd: "/foreign"}}],
    [header({ forked_from_thread_id: "foreign" })], [header({ forked_from_id: "foreign" }), usage(100)], [header({ source: { subagent: {} } }), usage(100)]]) {
    await assert.rejects(from(records), /thread (identity|header)|outside this thread/);
  }
});

test("reports the latest completed post-compaction request only", async () => {
  const prefix = [header(), usage(1400), { type: "compacted", payload: { replacement_history: [] } }];
  assert.equal((await from(prefix)).now, null);
  const s = await from([...prefix, usage(1100)]);
  assert.equal(s.now.inputTokens, 1100);
  assert.equal(s.now.compactions, 1);
  assert.equal(s.start.inputTokens, 1400);
});

test("a mislabeled descriptor consumes exactly the header before returning a denial", async () => {
  const { default: fs } = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const file = join(dir, randomUUID());
  const line = JSON.stringify(header({ id: "foreign" })) + "\n";
  await writeFile(file, line + JSON.stringify(message("user", "NEVER READ")) + "\n");
  const input = await open(file, "r");
  const original = fs.readSync;
  let maximumReadOffset = 0, bufferedReads = 0;
  fs.readSync = function(fd, buffer, offset, length, position) {
    const n = original.apply(this, arguments);
    if (fd === input.fd) maximumReadOffset = Math.max(maximumReadOffset, position + n);
    return n;
  };
  // Body records use handle.read. Count any attempt even if arguments are wrong.
  const originalRead = input.read.bind(input);
  input.read = function(...args) { bufferedReads++; return originalRead(...args); };
  try {
    syncBuiltinESMExports();
    await assert.rejects(snapshot("panel", {id: threadId, cwd, model: null, input}), /identity/);
    assert.equal(maximumReadOffset, Buffer.byteLength(line));
    assert.equal(bufferedReads, 0);
  } finally {
    fs.readSync = original;
    syncBuiltinESMExports();
    await input.close();
  }
});
