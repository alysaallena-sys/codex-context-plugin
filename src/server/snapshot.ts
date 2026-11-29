// The scope gate supplies this exact descriptor, with ownership checked before opening.
import type { FileHandle } from "node:fs/promises";
import type { Block, ContextSnapshot, View } from "../types.js";
import { readRollout, type BlockKey, type Rollout, type Tally } from "./rollout.js";
import { findProblems } from "./problems.js";
import { exactTokens, loadTokenizer } from "./tokens.js";

type CurrentThread = { id: string; cwd: string; model: string | null; input: FileHandle };

const LABELS: Record<Block["key"], string> = {
  system: "System prompt", agents: "AGENTS.md", skills: "Skills catalog", permissions: "Permissions",
  environment: "Environment", app: "App context", collaboration: "Collaboration mode",
  apps: "Apps", plugins: "Plugins", multiAgent: "Multi-agent", other: "Other instructions",
};

function blocks(systemTokens: number, parts: Map<BlockKey, Tally>): Block[] {
  const all = new Map<Block["key"], Tally>(parts);
  if (systemTokens) all.set("system", { tokens: systemTokens, copies: 1 });
  return (Object.keys(LABELS) as Block["key"][]).filter((key) => all.has(key)).map((key) => {
    const { tokens, copies } = all.get(key)!;
    return { key, label: LABELS[key], tokens: Math.round(tokens / copies), copies };
  });
}
const total = (list: Block[]) => list.reduce((sum, b) => sum + b.tokens * b.copies, 0);

function startOf(first: NonNullable<Rollout["start"]>): NonNullable<ContextSnapshot["start"]> {
  const list = blocks(first.systemTokens, first.blocks);
  return { inputTokens: first.inputTokens, blocks: list, userTokens: first.userTokens,
    toolsTokens: Math.max(0, first.inputTokens - total(list) - first.userTokens) };
}

export async function contextSnapshot(view: View, thread: CurrentThread): Promise<ContextSnapshot> {
  await loadTokenizer();
  const { size } = await thread.input.stat();
  const rollout = await readRollout(thread.id, thread.cwd, thread.input, size);
  const start = rollout.start && startOf(rollout.start);
  const latest = rollout.latest;
  const breakdownAvailable = Boolean(start && latest?.complete);
  const list = latest && breakdownAvailable ? blocks(latest.systemTokens, latest.blocks) : [];
  const toolsTokens = breakdownAvailable ? start!.toolsTokens : 0;
  const now = latest && {
    breakdownAvailable, inputTokens: latest.inputTokens, blocks: list, toolsTokens, compactions: latest.compactions,
    conversationTokens: breakdownAvailable ? Math.max(0, latest.inputTokens - total(list) - toolsTokens) : 0,
  };
  const notes = ["Input totals come from Codex. Category sizes are estimates. Tools and request framing share a residual estimate."];
  if (rollout.partial) notes.push("Only the current segment is available. Compactions count only this segment. Earlier segments were not opened.");
  if (latest && !breakdownAvailable) notes.push("The recorded input total is available. The file does not contain enough history for a category breakdown.");
  const agentBlock = list.find(block => block.key === "agents");
  const agents = { files: [], projectRoot: null, projectBytes: 0, projectBudget: 0, loadedTokens: agentBlock?.tokens ?? 0 };
  const problems = findProblems({ now, contextWindow: rollout.contextWindow, agents, skills: rollout.skills });
  return {
    view, thread: { id: thread.id, title: "Current chat", cwd: null, model: thread.model, isCurrent: true, rolloutBytes: size },
    usage: rollout.usage, contextWindow: rollout.contextWindow, exactTokens: exactTokens(), start, now,
    agents, skills: rollout.skills, compaction: null, problems, notes, errors: [], generatedAt: Date.now(),
  };
}
