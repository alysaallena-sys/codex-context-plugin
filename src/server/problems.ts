// Turns what the snapshot measured into issues a user can act on. Each one carries a short
// tip for its row and, behind the info icon, why it matters and how we know.
import type { ContextSnapshot, Problem } from "../types.js";

type Input = Pick<ContextSnapshot, "now" | "contextWindow" | "agents" | "skills">;
type Ranked = Problem & { weight: number };

const CONTEXT_FULL = 0.75;
const AGENTS_LARGE_TOKENS = 2000;
const SEVERITY = { high: 0, medium: 1, low: 2 };

const k = (n: number) => (n < 1000 ? String(n) : `${(n / 1000).toFixed(n < 10_000 ? 1 : 0).replace(/\.0$/, "")}K`);
const int = (n: number) => n.toLocaleString("en-US");
const perRequest = (tokens: number) => `${k(tokens)} / request`;
const list = (names: string[]) => (names.length < 3 ? names.join(" and ") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

function contextFull({ now, contextWindow }: Input): Ranked | null {
  if (!now || !contextWindow) return null;
  const used = now.inputTokens / contextWindow;
  if (used < CONTEXT_FULL) return null;
  return {
    id: "context-full",
    severity: "high",
    title: `Context ${Math.round(used * 100)}% full`,
    cost: null,
    tip: "Wrap up and continue in a new thread",
    why: `${k(now.inputTokens)} of ${k(contextWindow)} in use. Near the limit Codex compacts the thread and keeps only a summary, so earlier details can get lost.`,
    evidence: `The latest request used ${int(now.inputTokens)} of ${int(contextWindow)} tokens. Warning at 75% is our threshold.`,
    basis: "rule",
    panel: null,
    weight: now.inputTokens,
  };
}

function skillsDuplicated({ skills }: Input): Ranked | null {
  const names = skills.duplicates.filter((name) => !name.includes(":"));
  if (!names.length) return null;
  const copies = names.map((name) => {
    const standalone = skills.entries.find((e) => e.name === name);
    const plugin = skills.entries.find((e) => e.name === `${name}:${name}`);
    return { name, extra: Math.min(standalone?.tokens ?? 0, plugin?.tokens ?? 0) };
  });
  const extra = copies.reduce((sum, c) => sum + c.extra, 0);
  return {
    id: "skills-duplicated",
    severity: "low",
    title: names.length === 1 ? "Duplicate skill" : `${names.length} duplicate skills`,
    cost: perRequest(extra),
    tip: "Turn off one copy of each",
    why: `${list(names)} ${names.length === 1 ? "is" : "are each"} installed twice, on ${names.length === 1 ? "its" : "their"} own and inside a plugin, so the catalog lists ${names.length === 1 ? "it" : "them"} twice.`,
    evidence: "The catalog lists both “name” and “name:name”. Matched by name, so most likely the same skill.",
    basis: "measured",
    panel: null,
    weight: extra,
  };
}

function resent({ now }: Input): Ranked[] {
  return (now?.blocks ?? [])
    .filter((b) => (b.key === "agents" || b.key === "skills") && b.copies > 1)
    .map((b) => {
      const extra = b.tokens * (b.copies - 1);
      return {
        id: `resent-${b.key}`,
        severity: b.key === "skills" ? ("medium" as const) : ("low" as const),
        title: `${b.label} sent ${b.copies === 2 ? "twice" : `${b.copies} times`}`,
        cost: `+${perRequest(extra)}`,
        tip: "Start a new thread to drop old copies",
        why: `${b.key === "skills" ? "Your skills changed after this thread started (a plugin was installed or updated, or a skill turned on or off)" : "AGENTS.md changed after this thread started"}, so Codex sent it again. Old copies stay in context until the thread is compacted.`,
        evidence: `This thread's history holds ${b.copies} copies of it since the last compaction.`,
        basis: "measured" as const,
        panel: null,
        weight: extra,
      };
    });
}

function agentsLarge({ agents }: Input): Ranked | null {
  if (agents.loadedTokens < AGENTS_LARGE_TOKENS) return null;
  return {
    id: "agents-large", severity: "medium", title: "Long AGENTS.md instructions",
    cost: perRequest(agents.loadedTokens), tip: "Review the instructions included in this chat",
    why: "Long loaded instructions consume part of each request's context.",
    evidence: "The recorded instruction block exceeds this panel's threshold of 2,000 estimated tokens.",
    basis: "rule", panel: null, weight: agents.loadedTokens,
  };
}

export function findProblems(input: Input): Problem[] {
  const found = [
    contextFull(input),
    ...resent(input),
    agentsLarge(input),
    skillsDuplicated(input),
  ].filter((p): p is Ranked => p !== null);
  found.sort((a, b) => SEVERITY[a.severity] - SEVERITY[b.severity] || b.weight - a.weight);
  return found.map(({ weight: _weight, ...problem }) => problem);
}
