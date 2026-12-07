# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Metadator is an Obsidian plugin that generates metadata (description, title, and the optional `eyebrow` and `kind` choice fields) for notes using the Anthropic Claude API. The user runs a command, the plugin sends note content to Claude with a `submit_metadata` tool call (forced via `tool_choice` where the model accepts it, `auto` plus an explicit instruction where it does not — see `MODEL_FAMILIES` in the adapter, which also sets each family's output budget and effort), validates the tool's structured input, and writes the results into the note's YAML frontmatter. There is no folder or bulk run and no tag generation: the plugin neither reads nor writes `tags`. A `metadator:generate path=` CLI handler (`src/cli.ts`) starts a run on one named file and answers at once, and `metadator:result id=` prints the outcome as JSON, reading the frontmatter back from disk so the output is what the note holds.

This is single-user personal tooling, not a general-purpose community plugin: the only installation is the maintainer's, breaking changes ship without migration paths, and feature requests from other users are out of scope.

A race within one API call (the user editing the note, or the plugin unloading, which is the only abort) defaults to **close** unless it loses data. One user runs this, and these windows are seconds long; #401 is the cost of fixing them anyway.

## Development Commands

```bash
bun run build            # check + bundle (the gate; no CI) + install into the vault
bun test src/metadata.test.ts            # one file
bun test -t "preserve"                   # one test / describe by name pattern
bun run compare-models [--models a,b] [--settings data.json] [--fields a,b] [note.md ...]   # Live API, side by side
```

`compare-models` hits the live API and bills real tokens; it is not part of any check. It is the quality check: note paths are given at run time and never committed, since the repo is public, and each note goes through `prepareContent`, so the model sees what the plugin sends. Where `kind` is asked for and the note has one, the answer is scored against it.

`bun run build` ends with `deploy.ts`, which copies `main.js` and `manifest.json` to `OBSIDIAN_DEPLOY_DEST` from `.env.local` (gitignored), or does nothing when it is unset:

```text
OBSIDIAN_DEPLOY_DEST=/absolute/path/to/vault/.obsidian/plugins/metadator
```

## Architecture

### Source Files

Most of `src/` is self-describing. These three exist in the shape they do for reasons the code cannot state:

- **[src/prompt.ts](src/prompt.ts)** — `buildPrompt`, a pure function shared by `metadata.ts` and `scripts/compare-models.ts`.
- **[src/adapters/frontmatter.ts](src/adapters/frontmatter.ts)** — `updateFrontMatter` over `app.fileManager.processFrontMatter`. It writes only if an `accepts(live)` predicate agrees, asked of the live frontmatter inside the callback; `metadata.ts` passes `willWrite`, so a decision made from the lagging metadata cache cannot overwrite what the user typed during the call.
- **[src/emptyValue.ts](src/emptyValue.ts)** — `isEmptyValue`, read through `willWrite` both when deciding to write and at write time. One definition, so the two cannot disagree.

### Key Patterns

- **Frontmatter updates** use `app.fileManager.processFrontMatter()`, not `parseYaml`/`stringifyYaml`. It rewrites the file on every call, so a field that would not change is never opened.
- **Token counting** uses a regex (`src/content/tokens.ts`). Its trailing `\S` catch-all is load-bearing: without it emoji and markdown syntax vanish from the count. Spaces and tabs stay uncounted on purpose, approximating how BPE tokenizers absorb whitespace into the following word.
- **Truncation reconstructs by slicing the source string**, never by re-joining token text: `tokenize` returns `{text, start, end}` and `sliceTokens(source, run)` returns the span. Counting and reconstruction want opposite things from the same token array; re-joining drops or re-spaces every character the regex sees individually.
- **Anthropic client** is initialized with `dangerouslyAllowBrowser: true` since it runs inside Obsidian's Electron renderer.
- **Fields are declared once, in a descriptor.** `FIELDS` in `settings.ts` holds one `FieldDescriptor` per field, checked with `as const satisfies Record<MetadataField, FieldDescriptor>`; `METADATA_FIELDS` is `Object.keys(FIELDS)`. The prompt, tool schema, input validation, `shouldGenerate`, `planUpdates`, CLI output, settings normalization and the settings tab's rows all loop over it and read `FIELDS[field].<facet>`. Adding a field is its name in the `MetadataField` union, its descriptor, its settings and defaults, and a schema migration; walk tests in `settingsMigrate.test.ts` and `settingsTab.test.ts` cover it without new tests.
- **Choice fields** are those whose descriptor has `choice`, read through `choiceOf(field)`. The schema property is an enum of the configured values, plus `NO_CHOICE` (`""`) where `choice.allowsNone` says so. `validateMetadataInput` drops a missing or off-list value and never fails the request. `eyebrow` allows none; `kind` does not (`requiresChoice`), so a `kind` that would have been written but arrived without a listed value is reported in `unanswered` while the other fields are written.
- **`willWrite` is the one answer to "would this field be written?"**, for `shouldGenerate`, for `planUpdates`, and again inside `processFrontMatter` at write time, because the cache the plan read lags the editor. `preserve` writes only into an empty field, and a choice field never replaces an existing off-list value under either policy, so `regenerate` cannot turn a template's `kind: journal` into a listed value.
- **Write policy is per field** (`regenerate` | `preserve`). `planUpdates` decides every write before making any, which is what lets `dryRun` (its own `PreviewResult` type, so the command can never get a preview) report the plan and stop. It sorts each field by the live note after the call: `unchanged`, `missing` (a blank answer), or `unanswered` (a field that must name a value). Every write is a scalar.
- **API calls** use a system message for instructions and wrap article content in `<article-{requestId}>` in the user message. The per-request suffix keeps note content from closing the wrapper and having the rest read as instructions.
- **Retries are the SDK's alone**: `SDK_MAX_RETRIES` in `adapters/claude.ts`, pinned so a change is deliberate. There is no outer retry schedule.
- **One run controller per plugin lifetime**: `onload` creates one `AbortController`, `onunload` aborts it with `"plugin_unloaded"`, and every entry point passes its signal down. `isAbortError` (`src/errors.ts`) recognizes an `Error` or `DOMException` named `AbortError`, which is how Electron's fetch rejects. The SDK's own `APIUserAbortError` is not one, so the adapter wraps it as a `ClaudeApiError`; `metadata.ts` still reports a cancel because it checks `signal.aborted` first.
- **Per-file in-flight lock**: `src/inFlight.ts` is a module-level `Set` of paths shared by the command and the CLI handler, since both decide from a snapshot taken before a multi-second billed call. `generateMetadataForFile` captures `file.path` into `lockPath` _before_ the call and releases that: Obsidian mutates `TFile.path` in place on rename.
- **Domain and presentation split, on every entry point.** `singleNote.ts` is the command's UI shell, `cli.ts` the CLI's, and `metadata.ts` the headless core both call. `metadata.ts` renders nothing: notices go down, prose goes up. `metadator:generate` answers at once and `metadator:result` reads the run back from `CliRuns`, because the Obsidian CLI stops waiting after ~10–20 ms; `CliRuns.start` mints each id and never reissues one, since the id is the store's only key. Tests drive the headless modules directly; the shells' tests check wiring and rendering.
- **`FileResult.reason` is a closed union, not prose: prose may be displayed, never matched.** Of `SkipReason`'s members, `nothing_written`, `unchanged` and `cancelled_after_call` are the only skips after a _billed_ call, and `locked` the only one meaning "try again in a minute". A renderer that needs to know which kind of error occurred gets a typed carrier, checked with `instanceof`: `ClaudeApiError`, or `IncompleteRunError`, which holds every reason a billed run fell short at once (failed writes, `unreached`, `unanswered`, whether anything was `written`) so the notice drops none. A non-`ClaudeApiError` is not necessarily a write failure: a throwing `cachedRead` lands in the same catch.
- **Settings schema migrations**: `schemaVersion` is stamped onto every saved file, and migrations live in `MIGRATIONS` in `src/settingsMigrate.ts`, keyed by the version they produce. Add the next key and bump `CURRENT_SCHEMA_VERSION` in `settings.ts`; `applyMigrations` throws on a missing entry. On `kind === "future"` the plugin loads defaults and blocks writes for the session rather than clobber forward-version data. The settings tab writes through `migrateSettings` too, so an edit stores exactly what a reload would produce; the tab is declarative (`getSettingDefinitions()`) and its tests assert on the definitions, not on DOM.
- **The API key is not a setting.** `MetadatorSettings` holds `anthropicApiKeySecret`, the ID of a secret in Obsidian's keychain; `main.ts`'s `config()` resolves it into a `MetadataConfig` when a command runs, and it is never saved. A plaintext `anthropicApiKey` in `data.json` is dropped by normalization. The secret's _name_ syncs with `data.json` but its _value_ stays on the device, so `apiKeyStatus` in `settingsTab.ts` reads names from `secretStorage.listSecrets()`, never a value, and tells a second device which secret to add.
- **Load and save decisions** are `decideLoad` / `decideSave` in `src/settingsStore.ts`, pure so "a newer `data.json` makes this install read-only" is testable without a `Plugin`. A synced `data.json` re-runs `loadSettings` through the tab's `reloadSettings`, which _cancels_ the debounced save rather than flushing it, so adopting another device's settings is not a write Sync carries back. `main.ts`'s wiring stays uncovered.
- **Obsidian-free modules**: `prompt.ts`, `emptyValue.ts`, `errors.ts`, `metadata.ts` and everything under `content/` must not import `obsidian` at module scope; the package ships types with no runtime, so such a module is reachable only under `bun test`'s mock. Nothing enforces this; check with `grep -rn 'from "obsidian"' src --include='*.ts' | grep -v 'import type'`.
- **SDK boundary**: `@anthropic-ai/sdk` may only be imported from `src/adapters/claude.ts`, enforced by Biome's `noRestrictedImports` (test files excepted, for mocking). Other modules use the adapter's `callClaudeForMetadata` and `ClaudeApiError`; token counts reach the logger through its `onUsage` option.
- **Structured logging**: when `debugLogging` is on, `src/logger.ts` writes `console.log`/`console.error("[Metadator]", payload)` with an `event` and fields from `LogFields`. A `requestId` (`newRequestId`, 8 hex chars from `Math.random`; collisions are acceptable because the file path and event disambiguate) is minted per call, and write-failure logs carry it.

## Build System

`main.js` is build output and gitignored. The vault gets it from `bun run build`, and a release attaches a fresh build.

## Release Process

Use the `release-gate` then `release-ship` skills — do not tag by hand. Tags are bare semver (`1.2.3`) and must agree with `package.json`, `manifest.json` and `versions.json`, which `version-bump.ts` (the `version` script) keeps in step; the release carries `main.js` + `manifest.json`.

## Tests and Code Style

Biome (`biome.json`) styles code and `bun fmt` styles markdown; `bun run check`, and so `bun run build`, runs both and then the test suite.

`tsconfig.json` turns on `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes`. Answer an indexed read with a narrowing local or `?.`, not `!`; an optional field filled from a value that may be undefined is declared `?: T | undefined`.

Every test file is named for its source and sits beside it: `foo.ts` is covered by `foo.test.ts`. Adding a test means extending that file. The `.claude/settings.json` `PostToolUse` hook depends on this naming: it runs `${file%.ts}.test.ts` after an edit, and says so when a source file has none (today `main.ts` and `errors.ts`).

**Mocking contract**: `bunfig.toml` preloads `src/test-preload.ts`, which installs `mock.module("obsidian", () => obsidianDoubles)` for every test file. A test needing a richer double must re-mock `"obsidian"` while spreading `obsidianDoubles` (in `src/testDoubles.ts`), or the class identities `instanceof` depends on diverge for the rest of the run.
