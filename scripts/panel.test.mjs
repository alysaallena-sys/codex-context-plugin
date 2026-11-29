import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { transform } from "esbuild";

class Element {
  children = []; listeners = {}; textContent = ""; style = { setProperty() {} };
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; this.textContent = ""; }
  setAttribute() {}
  addEventListener(name, fn) { this.listeners[name] = fn; }
  text() { return [this.textContent, ...this.children.map(n => typeof n === "string" ? n : n.text())].join(" "); }
}
const panel = new Element(), refreshButton = new Element(), document = new Element(), window = new Element();
document.visibilityState = "visible";
document.getElementById = id => id === "refresh" ? refreshButton : panel;
document.createElement = document.createDocumentFragment = () => new Element();
document.documentElement = new Element();
const calls = [];
let host;
class MockApp {
  constructor() { host = this; }
  addEventListener(name, fn) { this[name] = fn; }
  getHostContext() { return {}; }
  async connect() {}
  callServerTool(params, options) {
    return new Promise(resolve => calls.push({resolve, params, signal:options.signal}));
  }
}
const path = new URL("../src/app/index.ts", import.meta.url);
const src = readFileSync(path, "utf8").replace(/^import [^\n]*from "@modelcontextprotocol\/ext-apps";/m,
  "const {App, applyDocumentTheme, applyHostStyleVariables}=globalThis.__sdk;");
const js = await transform(src, { loader:"ts", format:"iife" });
vm.runInNewContext(js.code, { document, window, AbortController, __sdk:{App:MockApp,applyDocumentTheme(){},applyHostStyleVariables(){}} });
const tick = () => new Promise(resolve=>setImmediate(resolve));
const ready = n => ({structuredContent:{status:"ready",view:"panel",inputTokens:n,contextWindow:3000,compactions:1,
  categories:[{key:"conversation",tokens:n}],usedTokenizer:true}});
const skip = {structuredContent:{status:"skipped",view:"panel"}};
await tick();
assert.equal(calls.length,1);
calls[0].resolve(ready(456)); await tick(); assert.match(panel.text(),/456/);
host.ontoolinput({arguments:{}}); assert.doesNotMatch(panel.text(),/456/);
host.ontoolresult(ready(456)); host.hostcontextchanged({toolInfo:{id:"b"}});
assert.equal(calls.length,3); assert(calls[1].signal.aborted);
calls[2].resolve(skip); await tick(); calls[1].resolve(ready(456)); await tick();
assert.match(panel.text(),/skipped/); assert.doesNotMatch(panel.text(),/456/);
refreshButton.listeners.click(); assert.equal(calls.length,4); calls[3].resolve(ready(789)); await tick();
assert.match(panel.text(),/789/);
document.visibilityState="hidden"; document.listeners.visibilitychange(); assert.doesNotMatch(panel.text(),/789/);
document.visibilityState="visible"; document.listeners.visibilitychange();
assert.equal(calls.length,5); calls[4].resolve(skip); await tick(); assert.doesNotMatch(panel.text(),/789/);
for(const {params} of calls) assert.deepEqual(JSON.parse(JSON.stringify(params)),{name:"context.refresh",arguments:{view:"panel"}});
console.log("PASS: selection invalidation, logged-out/denied refresh, out-of-order race, stale initial host result, hide/show, selector-free requests");
