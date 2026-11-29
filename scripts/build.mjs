// Builds the installable plugin into plugins/context: node scripts/build.mjs [--out <dir>]
import { build } from "esbuild";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const author = { name: "Dmitry Nehaychik", url: "https://github.com/nnixaa" };
const homepage = "https://github.com/alysaallena-sys/codex-context-plugin";
const pkg = JSON.parse(await readFile("package.json", "utf8"));

const args = process.argv.slice(2);
const outArg = args[args.indexOf("--out") + 1];
const out = resolve(args.includes("--out") && outArg ? outArg : "plugins/context");

const app = await build({
  entryPoints: ["src/app/index.ts"],
  bundle: true,
  write: false,
  format: "iife",
  platform: "browser",
  target: "es2022",
  minify: true,
  logLevel: "warning",
});
const template = await readFile("src/app/index.html", "utf8");
const html = template.replace(
  "<!-- APP_SCRIPT -->",
  () => `<script>${app.outputFiles[0].text.replace(/<\/script/gi, "<\\/script")}</script>`,
);

await rm(out, { recursive: true, force: true });
await mkdir(join(out, ".codex-plugin"), { recursive: true });

// The tokenizer ranks are a separate bundle with a stable name: a running server may import
// them lazily after a reinstall replaced the files.
await build({
  entryPoints: { server: "src/server/index.ts", o200k: "src/server/o200k.ts" },
  bundle: true,
  outdir: join(out, "dist"),
  format: "esm",
  platform: "node",
  target: "node22",
  logLevel: "warning",
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  define: { __VERSION__: JSON.stringify(pkg.version) },
});
await writeFile(join(out, "dist/app.html"), html);
await cp("assets", join(out, "assets"), { recursive: true });

const manifest = {
  name: "context",
  version: pkg.version,
  description: "Read-only context statistics for the current verified Codex chat.",
  author,
  homepage,
  license: "MIT",
  mcpServers: "./.mcp.json",
  interface: {
    displayName: "Context (Current Chat)",
    shortDescription: "See what fills this chat’s context",
    longDescription:
      "Shows measured input and estimated categories from the current, authorized chat. Protected and unverified chats are skipped before their history is opened.",
    developerName: "alysaallena-sys (fork of nnixaa)",
    websiteUrl: homepage,
    category: "Developer Tools",
    capabilities: ["Interactive", "Read"],
    composerIcon: "./assets/icon.svg",
    logo: "./assets/icon.svg",
    defaultPrompt: ["@Context what is using my context?"],
  },
};
const mcp = { mcpServers: { "context-scoped": { command: "node", args: ["./dist/server.js"], cwd: "." } } };
await writeFile(join(out, ".codex-plugin/plugin.json"), JSON.stringify(manifest, null, 2) + "\n");
await writeFile(join(out, ".mcp.json"), JSON.stringify(mcp, null, 2) + "\n");
console.log(`Built ${out} (context v${pkg.version})`);
