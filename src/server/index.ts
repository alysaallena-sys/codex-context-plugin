import { readFile } from "node:fs/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod/v4";
import type { Block, ContextSnapshot, View } from "../types.js";
import { withCurrentThread } from "./scope.js";
import { contextSnapshot } from "./snapshot.js";

declare const __VERSION__: string;
const UI = `ui://context/app-${__VERSION__}`;
const html = await readFile(new URL("./app.html", import.meta.url), "utf8");
const svg = await readFile(new URL("../assets/icon.svg", import.meta.url), "utf8");
const icon = { src: "data:image/svg+xml," + encodeURIComponent(svg), mimeType: "image/svg+xml", sizes: ["any"] };

const categoryNames = {
  conversation: "Conversation",
  tools: "Tool definitions and request framing",
  skills: "Skills catalog",
  system: "System instructions",
  agents: "AGENTS.md instructions",
  plugins: "Plugin instructions",
  multiAgent: "Multi-agent instructions",
  other: "Other instructions",
} as const;
export type Category = keyof typeof categoryNames;
type Categories = { key: Category; tokens: number }[];
type Counts = { input: number | null; cachedInput: number | null; output: number | null;
  reasoningOutput: number | null; total: number | null };

function publicCounts(value: Counts | null | undefined): Counts | null {
  if (!value) return null;
  const count = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null;
  return { input: count(value.input), cachedInput: count(value.cachedInput), output: count(value.output),
    reasoningOutput: count(value.reasoningOutput), total: count(value.total) };
}
export type PublicSnapshot =
  | { status: "skipped"; view: View }
  | {
      status: "ready"; view: View; contextWindow: number | null;
      inputTokens: number | null; compactions: number | null;
      categories: Categories | null; usedTokenizer: boolean;
      firstInputTokens: number | null; observedSkillCount: number | null;
      latestUsage: Counts | null; cumulativeUsage: Counts | null;
    };

function categoryFor(key: Block["key"]): Category {
  switch (key) {
    case "system": case "skills": case "agents": case "plugins": case "multiAgent": return key;
    default: return "other";
  }
}

// Project the internal snapshot to numeric counters and fixed keys before releasing it.
function publicSnapshot(snapshot: ContextSnapshot): PublicSnapshot {
  const { view, contextWindow, now } = snapshot;
  let categories: Categories | null = null;
  if (now?.breakdownAvailable) {
    const counts = new Map<Category, number>([["conversation", now.conversationTokens], ["tools", now.toolsTokens]]);
    for (const block of now.blocks) {
      const key = categoryFor(block.key);
      counts.set(key, (counts.get(key) ?? 0) + block.tokens * block.copies);
    }
    const rows = Array.from(counts, ([key, tokens]) => ({ key, tokens }));
    const consistent = rows.every(row => Number.isSafeInteger(row.tokens) && row.tokens >= 0)
      && rows.reduce((sum, row) => sum + row.tokens, 0) === now.inputTokens;
    if (consistent) categories = rows.filter(row => row.tokens > 0);
  }
  return { status: "ready", view, contextWindow, inputTokens: now?.inputTokens ?? null,
    compactions: now?.compactions ?? null, categories, usedTokenizer: snapshot.exactTokens,
    firstInputTokens: snapshot.start?.inputTokens ?? null,
    observedSkillCount: now?.blocks.some(block => block.key === "skills") ? snapshot.skills.entries.length : null,
    latestUsage: publicCounts(snapshot.usage?.last), cumulativeUsage: publicCounts(snapshot.usage?.cumulative) };
}

function summary(value: PublicSnapshot): string {
  if (value.status === "skipped") return "Context inspection skipped.";
  if (value.inputTokens === null) return "No recorded input count is available for this chat.";
  const window = value.contextWindow === null ? "" : ` of a ${value.contextWindow}-token window`;
  const lines = [`Latest request: ${value.inputTokens} input tokens${window}.`,
    `Compactions observed in this segment: ${value.compactions ?? 0}.`];
  if (value.firstInputTokens !== null) lines.push(`First recorded request: ${value.firstInputTokens} input tokens.`);
  if (value.observedSkillCount !== null) lines.push(`Skills observed in the catalog: ${value.observedSkillCount}.`);
  for (const [label, usage] of [["Latest request", value.latestUsage], ["Cumulative", value.cumulativeUsage]] as const) {
    if (!usage) continue;
    const fields = [["input", usage.input], ["cached input", usage.cachedInput], ["output", usage.output],
      ["reasoning output", usage.reasoningOutput], ["total", usage.total]] as const;
    const known = fields.filter(([, n]) => n !== null).map(([kind, n]) => `${kind} ${n}`);
    if (known.length) lines.push(`${label} usage: ${known.join(", ")}.`);
  }
  if (value.categories) {
    lines.push("Estimated categories:", ...value.categories.map(row => `- ${categoryNames[row.key]}: ${row.tokens} tokens`));
  } else {
    lines.push("A category breakdown is unavailable for this request.");
  }
  return lines.join("\n");
}

async function inspect(view: View, meta: Record<string, unknown> | undefined) {
  let value: PublicSnapshot = { status: "skipped", view };
  try {
    const ready = await withCurrentThread(meta, async thread => publicSnapshot(await contextSnapshot(view, thread)));
    if (ready) value = ready;
  } catch {
    // All unavailable scopes and read failures produce the same response.
  }
  return { content: [{ type: "text" as const, text: summary(value) }], structuredContent: { ...value } };
}

const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const server = new McpServer({ name: "context", title: "Context", version: __VERSION__, icons: [icon] });

registerAppResource(server, "Context", UI, {}, async () => ({
  contents: [{
    uri: UI, mimeType: RESOURCE_MIME_TYPE, text: html,
    _meta: {
      ui: { csp: { connectDomains: [], resourceDomains: [] } },
      "openai/ui": { availableDisplayModes: ["inline", "fullscreen"] },
    },
  }],
}));

server.registerTool("context.panel", {
  title: "Context", description: "Show context counts beside the current chat.",
  inputSchema: z.strictObject({}), annotations: readOnly,
  _meta: { ui: { resourceUri: UI, visibility: ["app"] }, "openai/ui": { entrypoints: [{ type: "thread" }] }, "openai/iconStyle": "monochrome" },
}, async (_args, extra) => inspect("panel", extra._meta));

server.registerTool("context.inspect", {
  title: "Inspect context", description: "Show the current chat’s latest input count and estimated context categories.",
  inputSchema: z.strictObject({}), annotations: readOnly,
  _meta: { ui: { resourceUri: UI }, "openai/ui": { entrypoints: [] }, "openai/iconStyle": "monochrome" },
}, async (_args, extra) => inspect("inline", extra._meta));

server.registerTool("context.refresh", {
  title: "Refresh context", description: "Read the current chat’s context counts again.",
  inputSchema: z.strictObject({ view: z.enum(["panel", "inline"]).default("panel") }), annotations: readOnly,
  _meta: { ui: { visibility: ["app"] } },
}, async ({ view }, extra) => inspect(view, extra._meta));

await server.connect(new StdioServerTransport());
