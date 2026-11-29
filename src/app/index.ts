import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import type { Category, PublicSnapshot } from "../server/index.js";

const labels: Record<Category, string> = {
  conversation: "Conversation", tools: "Tool definitions and request framing", skills: "Skills catalog",
  system: "System instructions", agents: "AGENTS.md instructions", plugins: "Plugin instructions",
  multiAgent: "Multi-agent instructions", other: "Other instructions",
};
const app = new App({ name: "context", version: "1" });
const panel = document.getElementById("context-app")!;
const button = document.getElementById("refresh") as HTMLButtonElement;
const number = new Intl.NumberFormat();
const percentage = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 });
let connected = false;
let epoch = 0;
let active: AbortController | undefined;

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function showMessage(message: string) {
  panel.replaceChildren(element("p", message, "muted"));
}

function render(snapshot: PublicSnapshot | undefined) {
  if (snapshot?.status !== "ready") return showMessage("Context inspection skipped.");
  const { inputTokens, contextWindow, categories, compactions } = snapshot;
  if (inputTokens === null) return showMessage("No recorded input count is available for this chat.");
  const content = document.createDocumentFragment();
  const metric = element("div", undefined, "metric");
  metric.append(element("span", "Latest request input"), element("strong", number.format(inputTokens)));
  content.append(metric);
  const hasWindow = contextWindow !== null && contextWindow > 0;
  if (hasWindow) content.append(element("small", `${percentage.format(inputTokens / contextWindow)} of ${number.format(contextWindow)} tokens`));
  const total = hasWindow ? Math.max(inputTokens, contextWindow) : inputTokens;
  const bar = element("div", undefined, "bar");
  bar.setAttribute("aria-hidden", "true");
  if (total) {
    for (const row of categories ?? [{ key: "used", tokens: inputTokens }]) {
      const segment = element("i", undefined, row.key);
      segment.style.width = `${100 * row.tokens / total}%`;
      bar.append(segment);
    }
    content.append(bar);
  }
  if (categories !== null) {
    const list = element("ul");
    for (const { key, tokens } of categories) {
      const row = element("li");
      const name = element("span");
      const swatch = element("i", undefined, key);
      swatch.setAttribute("aria-hidden", "true");
      name.append(swatch, labels[key]);
      row.append(name, element("span", number.format(tokens)));
      list.append(row);
    }
    content.append(list, element("small", snapshot.usedTokenizer
      ? "Category sizes are estimates. Tool definitions and request framing share one estimate."
      : "Category sizes use a byte-based estimate. Tool definitions and request framing share one estimate."));
  } else {
    content.append(element("p", "Category estimates are unavailable for this request.", "muted"));
  }
  const details = element("dl", undefined, "foot");
  function add(label: string, value: number | null | undefined) {
    if (value != null) details.append(element("dt", label), element("dd", number.format(value)));
  }
  add("First recorded input", snapshot.firstInputTokens);
  add("Skills observed in catalog", snapshot.observedSkillCount);
  add("Compactions in this segment", compactions);
  add("Latest cached input", snapshot.latestUsage?.cachedInput);
  add("Latest output", snapshot.latestUsage?.output);
  add("Cumulative input", snapshot.cumulativeUsage?.input);
  add("Cumulative cached input", snapshot.cumulativeUsage?.cachedInput);
  add("Cumulative output", snapshot.cumulativeUsage?.output);
  add("Cumulative reasoning output", snapshot.cumulativeUsage?.reasoningOutput);
  add("Cumulative total", snapshot.cumulativeUsage?.total);
  if (details.children.length) content.append(details);
  panel.replaceChildren(content);
}

function clear(message: string) {
  ++epoch;
  active?.abort();
  active = undefined;
  button.disabled = !connected;
  showMessage(message);
}

async function refresh() {
  clear("Loading…");
  if (!connected || document.visibilityState === "hidden") return;
  const request = epoch;
  const controller = new AbortController();
  active = controller;
  button.disabled = true;
  const view = app.getHostContext()?.toolInfo?.tool.name === "context.inspect" ? "inline" : "panel";
  try {
    // The host stamps the call with its current thread. The page never supplies a selector.
    const result = await app.callServerTool({ name: "context.refresh", arguments: { view } }, { signal: controller.signal });
    if (request === epoch) render(result.isError ? undefined : result.structuredContent as PublicSnapshot | undefined);
  } catch {
    if (request === epoch) render(undefined);
  } finally {
    if (request === epoch) { active = undefined; button.disabled = false; }
  }
}

function applyAppearance(context: ReturnType<typeof app.getHostContext>) {
  if (context?.theme) applyDocumentTheme(context.theme);
  if (context?.styles?.variables) applyHostStyleVariables(context.styles.variables);
  const bottom = context?.safeAreaInsets?.bottom ?? 0;
  document.documentElement.style.setProperty("--safe-bottom", `${bottom}px`);
}

button.addEventListener("click", () => { void refresh(); });
app.ontoolinputpartial = app.ontoolinput = () => clear("Loading…");
app.ontoolcancelled = () => clear("Context inspection skipped.");
// A late launch result can belong to a previous selection. Revalidate with the host.
app.ontoolresult = () => { void refresh(); };
app.addEventListener("hostcontextchanged", change => {
  applyAppearance(app.getHostContext());
  // The SDK also emits this event for purely visual changes such as container height.
  if (Object.keys(change).some(key => !["theme", "styles", "locale", "safeAreaInsets", "containerDimensions", "displayMode", "availableDisplayModes"].includes(key))) void refresh();
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") clear("Loading…");
  else void refresh();
});
window.addEventListener("pagehide", () => clear("Loading…"));
window.addEventListener("pageshow", event => { if (event.persisted) void refresh(); });
app.connect().then(() => {
  connected = true;
  applyAppearance(app.getHostContext());
  void refresh();
}).catch(() => clear("Context inspection skipped."));
