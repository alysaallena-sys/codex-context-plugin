// Compute one snapshot from one already-authorized file descriptor. The reader never
// opens a path, follows a history link, or retains a previous request's data.
import { readSync } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import type { Block, ContextSnapshot, TokenUsage } from "../types.js";
import { countTokens } from "./tokens.js";

export type BlockKey = Exclude<Block["key"], "system">;
export type Tally = { tokens: number; copies: number };

type RecordedRequest = {
  inputTokens: number;
  systemTokens: number;
  blocks: Map<BlockKey, Tally>;
  userTokens: number;
  compactions: number;
  complete: boolean;
};

export type Rollout = {
  start: RecordedRequest | null;
  latest: RecordedRequest | null;
  contextWindow: number | null;
  partial: boolean;
  skills: ContextSnapshot["skills"];
  usage: ContextSnapshot["usage"];
};

// Codex emits tagged developer and user records for these context contributors.
const TAGS: [string, BlockKey][] = [
  ["# AGENTS.md instructions", "agents"],
  ["<skills_instructions>", "skills"],
  ["<permissions instructions>", "permissions"],
  ["<environment_context>", "environment"],
  ["<app-context>", "app"],
  ["<collaboration_mode>", "collaboration"],
  ["<apps_instructions>", "apps"],
  ["<codex_apps", "apps"],
  ["<external_codex_apps", "apps"],
  ["<plugins_instructions>", "plugins"],
  ["<recommended_plugins>", "plugins"],
  ["<multi_agent_mode>", "multiAgent"],
  ["<multi_agent_role>", "multiAgent"],
];

function catalog(text: string): ContextSnapshot["skills"] {
  const entries: ContextSnapshot["skills"]["entries"] = [];
  let available = false;
  for (const line of text.split("\n")) {
    if (line.startsWith("#")) available = line.trim() === "### Available skills";
    if (!available) continue;
    const match = /^- ([A-Za-z0-9_-]+(?::[A-Za-z0-9_-]+)*):\s/u.exec(line);
    if (!match) continue;
    // The thread may contain private paths and instructions in the catalog.
    // Return only the skill identifier and the size of its entry.
    const name = match[1];
    entries.push({ name, plugin: name.includes(":") ? name.split(":")[0] : null, path: null, description: "",
      tokens: countTokens(line), units: Math.ceil((Buffer.byteLength(line) + 1) / 4) });
  }
  const names = new Set(entries.map(entry => entry.name));
  const duplicates = [...names].filter(name => !name.includes(":") && names.has(`${name}:${name}`));
  return { entries, tokens: entries.reduce((n, e) => n + e.tokens, 0),
    units: entries.reduce((n, e) => n + e.units, 0), budgetUnits: null, duplicates };
}

const CHUNK = 256 * 1024;
const MAX_RECORD = 16 * 1024 * 1024;
const MAX_HEADER = 512 * 1024;

// Before the metadata is verified, even buffering past the first newline could
// expose bytes of a different chat. Positional, one-byte reads leave the fd
// cursor untouched and stop on the header's delimiter.
function readHeader(input: FileHandle, size: number, threadId: string, cwd: string) {
  const buf = Buffer.allocUnsafe(Math.min(size, MAX_HEADER));
  for (let pos = 0; pos < buf.length; pos++) {
    if (readSync(input.fd, buf, pos, 1, pos) !== 1) break;
    if (buf[pos] !== 10) continue;
    let record;
    try { record = JSON.parse(buf.toString("utf8", 0, pos)); } catch {}
    if (record?.type !== "session_meta") throw Error("Current thread header is unavailable.");
    assertHeader(record.payload, threadId, cwd);
    return { payload: record.payload, end: pos + 1 };
  }
  throw Error("Current thread header is unavailable.");
}

// Fix the byte limit before scanning. A final unterminated record may still be
// in progress and belongs to the next refresh.
async function* records(input: FileHandle, from: number, size: number): AsyncGenerator<Buffer | null> {
  const chunk = Buffer.allocUnsafe(CHUNK);
  let parts: Buffer[] = [];
  let length = 0;
  for (let position = from; position < size;) {
    const { bytesRead } = await input.read(chunk, 0, Math.min(CHUNK, size - position), position);
    if (!bytesRead) break;
    const data = chunk.subarray(0, bytesRead);
    for (let start = 0; start < bytesRead;) {
      const newline = data.indexOf(10, start);
      const end = newline < 0 ? bytesRead : newline;
      length += end - start;
      if (length > MAX_RECORD) parts = [];
      else if (parts.length || newline < 0) parts.push(Buffer.from(data.subarray(start, end)));
      if (newline < 0) break;
      yield length > MAX_RECORD ? null : parts.length ? Buffer.concat(parts) : data.subarray(start, end);
      length = 0;
      parts = [];
      start = newline + 1;
    }
    position += bytesRead;
  }
}

function validCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function tokenUsage(raw: any): TokenUsage | null {
  if (!raw || typeof raw !== "object") return null;
  const get = (key: string): number | null => {
    const value = raw[key];
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  };
  return { input: get("input_tokens"), cachedInput: get("cached_input_tokens"), output: get("output_tokens"),
    reasoningOutput: get("reasoning_output_tokens"), total: get("total_tokens") };
}

const PARENT_FIELDS = [
  "forked_from_id", "forked_from_thread_id", "forked_from_session_id", "forked_from",
  "parent_thread_id", "parent_session_id", "parentThreadId", "parentSessionId",
];

function assertHeader(payload: any, threadId: string, cwd: string): void {
  if (payload?.id !== threadId || typeof cwd !== "string" || !cwd || payload.cwd !== cwd
      || PARENT_FIELDS.some(key => payload[key] != null)
      || payload.source?.subagent != null || payload.source?.subAgent != null
      || payload.thread_source?.subagent != null) {
    throw Error("Current thread identity or lineage could not be verified.");
  }
}

export async function readRollout(threadId: string, cwd: string, input: FileHandle, size: number): Promise<Rollout> {
  const result: Rollout = { start: null, latest: null, contextWindow: null, partial: false, skills: catalog(""), usage: null };
  const header = readHeader(input, size, threadId, cwd);
  result.partial = header.payload.history_base != null;
  let collecting = !result.partial;
  let complete = !result.partial;
  let firstUser = 0;
  const systemSize = (base: any) => countTokens(typeof base === "string" ? base : typeof base?.text === "string" ? base.text : "");
  let systemTokens = systemSize(header.payload.base_instructions);
  let compactions = 0;
  const blocks = new Map<BlockKey, Tally>();
  const seenThisRequest = new Set<BlockKey>();

  function message(payload: any): void {
    if (payload?.type !== "message") return;
    if (payload.role !== "user" && payload.role !== "developer") return;
    for (const part of Array.isArray(payload.content) ? payload.content : []) {
      if (typeof part?.text !== "string") continue;
      const text = part.text;
      const key = TAGS.find(([prefix]) => text.startsWith(prefix))?.[1] ?? (payload.role === "developer" ? "other" : null);
      if (!key) {
        if (collecting) firstUser += countTokens(text);
        continue;
      }
      const old = blocks.get(key) ?? { tokens: 0, copies: 0 };
      blocks.set(key, { tokens: old.tokens + countTokens(text), copies: old.copies + Number(!seenThisRequest.has(key)) });
      seenThisRequest.add(key);
      if (key === "skills") result.skills = catalog(text);
    }
  }

  for await (const line of records(input, header.end, size)) {
    // A completely empty line is not a rollout record.
    if (line?.length === 0) continue;
    let record;
    try { record = line && JSON.parse(line.toString("utf8")); } catch { record = null; }
    if (!record) {
      // A skipped line could be another thread header or an instruction record.
      // Return no report for a file with unverified ownership or malformed provenance.
      throw Error("This thread contains an unreadable or oversized record.");
    }
    const p = record.payload;
    if (record.type === "session_meta") {
      assertHeader(p, threadId, cwd);
      const base = p.base_instructions;
      if (typeof base === "string" || typeof base?.text === "string") systemTokens = systemSize(base);
    } else if (record.type === "turn_context" && p && Object.hasOwn(p, "cwd") && p.cwd !== cwd) {
      throw Error("The recorded turn is outside this thread's verified workspace.");
    } else if (record.type === "response_item") {
      message(p);
      if (p?.role === "assistant" || p?.type === "reasoning" || (typeof p?.type === "string" && p.type.endsWith("_call"))) collecting = false;
    } else if (record.type === "compacted") {
      compactions++;
      collecting = false;
      blocks.clear();
      seenThisRequest.clear();
      result.skills = catalog("");
      complete = !result.partial && Array.isArray(p?.replacement_history);
      if (Array.isArray(p?.replacement_history)) for (const item of p.replacement_history) message(item);
      result.usage = null;
      result.latest = null; // stale pre-compaction attribution is no longer current
      seenThisRequest.clear();
    } else if (record.type === "event_msg" && p?.type === "token_count") {
      const info = p.info;
      if (validCount(info?.model_context_window)) result.contextWindow = info.model_context_window;
      if (!validCount(info?.last_token_usage?.input_tokens)) continue;
      const request: RecordedRequest = { inputTokens: info.last_token_usage.input_tokens, systemTokens, blocks: new Map(blocks),
        userTokens: firstUser, compactions, complete };
      result.latest = request;
      result.usage = { last: tokenUsage(info.last_token_usage)!, cumulative: tokenUsage(info.total_token_usage) };
      if (!result.start && complete && !compactions) result.start = request;
      collecting = false;
      seenThisRequest.clear();
    }
  }
  return result;
}
