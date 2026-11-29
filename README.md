# Codex Context (Current Chat)

A read-only fork of [Codex Context](https://github.com/nnixaa/codex-context-plugin) for the Codex desktop side panel. Open **+ → Context (Current Chat)** in a registered chat. You can also request a numerical report in chat using the Context plugin. A panel refresh runs locally. If you invoke the tool in chat, Codex receives its numerical report.

## What the numbers mean

Codex records input, cached input, output, reasoning output, cumulative usage and the model window when those fields are available. The panel also reports observed compactions and estimates the composition of the latest input. It measures instruction text with the bundled o200k tokenizer, and estimates tools and request framing together from the first request. The estimates use only the selected chat segment. Reports omit unsupported values and omit the category chart when the segment does not establish a baseline.

## Access boundary

The plugin accepts the current thread ID supplied by the Codex host. Tool arguments cannot select another thread. Before opening a conversation file it checks a local controller policy, the exact thread and project registration, the live thread’s workspace, memory mode and lineage, and the expected location of the active segment. It refuses protected, unregistered, archived, forked or ambiguous inputs. A disabled or missing policy yields **Context inspection skipped**. Changes to registration apply to the next request and are checked again before releasing the current result.

Each request reads its own file descriptor. A header check validates the thread ID, workspace and provenance before reading conversation records. The parser does not follow ancestry, enumerate sessions, read project instructions from disk, change skills, or retain chat data between requests. The panel and inline report receive numbers and fixed category labels. There is no background index or analytics endpoint. This policy assumes the operating system, the Codex host and the local policy owner are trusted.

## Installation and policy

This fork requires Node.js with built-in SQLite and a local controller registry; the tested configuration uses macOS and Node 26. Register your own marketplace copy using the Codex plugin manager. For a reviewed local checkout:

```sh
codex plugin marketplace add /absolute/path/to/codex-context-plugin
codex plugin add context@codex-context-scoped
```

Store a file named `context-scope.json` in your Codex home. Its sole setting is `controllerConfig`, the absolute path to the existing local controller configuration. Keep the locator and policy files owned by the local user and deny writes to group and other users. Keep private paths, registries and protection lists outside this repository.

The controller config must enable verified scope and supply `registry_path` and a protection policy covering thread IDs, project IDs, workspace roots and title patterns. A chat must have a unique, local, verified nonprotected thread record, an allowed task-state policy, and a matching verified project record. The plugin never grants itself access or updates that registry. New or unregistered chats show the skip message. The directory name of an open project alone cannot grant access.

## Verification

```sh
npm ci --ignore-scripts
npm run typecheck
npm run build
npm test
npm audit
```

The privacy tests use temporary synthetic chats and can also verify a particular installed artifact with `node scripts/privacy-test.mjs --plugin /absolute/path/to/installed/context`. They cover the allowed chat, protected and unknown scopes, stale results, revoked access, path isolation and malformed provenance.

The upstream MIT license and original attribution are retained.
