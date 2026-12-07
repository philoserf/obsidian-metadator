# Changelog

## 5.5.2

Reverts 5.5.1. The code and documentation are 5.5.0's again; only the version moves forward.

### Removed

- Everything 5.5.1 added: the `cancelled_during_call` skip reason, the SDK-abort conversion, the usage guard, and the `onStart` option. A cancel is reported as `cancelled` again, as in 5.5.0. (#403)

## 5.5.1

A cancel no longer says a request was free when it may have been billed.

### Fixed

- **A cancel after the request was started has its own skip reason, `cancelled_during_call`.** Its notice says the request may have been billed. Before, it read as a plain `cancelled`. A cancel before the request is handed to the SDK is still `cancelled`, and one after the answer is still `cancelled_after_call`. Under a cancel, the cancel is reported, not any error that arrived with it. (#401, #403)
- **A real cancel is no longer reported as an API error.** The SDK's own abort error was read as an API failure. (#401, #403)
- **A response without token usage is no longer a failed run.** Usage is read only when debug logging asks for it and the response carries it, so this holds with logging on too. (#403)

### Internal

- `callClaudeForMetadata` takes an `onStart` callback, called as the request is handed to the SDK. Each `ClaudeApiError` keeps the SDK error as its `cause`. (#403)
- `main.js` grows from 451,810 to 452,283 bytes.
- `WALKTHROUGH.md` and `CLAUDE.md` are brought current.

## 5.5.0

A run now reports what happened to each field. A value you type while a run is in progress is kept. A cancelled run says it was billed and names what it never wrote. A run that falls short names every reason at once.

### Changed

- **The skip reason follows from each field's outcome.** Every field the run was asked to write ends written, kept, blank, answered none, unanswered, failed, or not reached. A run that writes nothing is `unchanged` when every field was kept or answered none: the note already held the answer, or you set the field during the call. It is `nothing_written` when a description or title came back blank. (#390, #396)
- **A cancel after the call is its own skip reason, `cancelled_after_call`.** Its notice says the request was still billed. (#390, #396)
- **A dry run lists blank answers** under `missing`, so a preview that proposes nothing predicts a `nothing_written` result. (#390, #396)
- **A run that falls short names every reason in one notice.** The reasons are a failed write, fields a cancel never reached, and an unanswered `kind`. The notice gives one sentence per reason and says the request was billed. In the CLI's error `reason`, the reasons are joined with `; ` and fields are named by your note's keys. A cancel before any write, with `kind` unanswered, is now an `error` naming both. (#395, #400)

### Fixed

- **A `preserve` field filled during the call is kept.** The run now reports it as unchanged instead of "nothing usable". (#390, #396)
- **A run cancelled after its first write no longer reports success.** It names the fields it never reached. (#395, #400)
- **`regenerate` keeps an off-list choice value typed during the call**, even before Obsidian's metadata cache has caught up. Each write now re-checks the note at the moment it writes. (#393, #398)
- **A `kind` the run was never going to write is no longer reported unanswered**, for example a `preserve` kind you cleared during the call. (#394, #399)

### Internal

- `IncompleteRunError` replaces `FrontmatterWriteError` and `UnansweredChoiceError`. `updateFrontMatter` takes an `accepts(live)` predicate instead of `update`/`update_if_empty`, and `planUpdates` decides the unanswered fields. (#393–#395, #398–#400)
- `usesAutoToolChoice` is deleted. Unreleased and dated model ids are tested on the request each family sends. (#391, #397)
- `@anthropic-ai/sdk` 1.14.0 → 1.17.0.
- `main.js` grows from 436,084 to 451,810 bytes.
- `WALKTHROUGH.md`, `THEORY.md`, `CLAUDE.md` and `README.md` are brought current.

## 5.4.0

A run whose answer the note already holds now says so instead of rewriting the note. Two CLI runs can no longer share an id. Each metadata field is declared once, in one descriptor.

### Changed

- **An unchanged answer is not written.** Under `regenerate`, a field whose answer equals what the note holds is left alone, so the file is not rewritten. When nothing is left to write and at least one answer was already there, the command says the answer is what the note already holds, and that the request was still billed. The new skip reason is `unchanged`, and a dry run lists those fields under `unchanged`. (#372, #383)
- **Sentence-case labels.** The write-policy options are now "Always regenerate" and "Preserve existing", and the truncation methods are "Beginning only", "Beginning and end" and "Headings and summaries". The stored values are the same, so nothing migrates. (#362, #379)
- **Debug logging says what it logs.** The setting used to promise prompts and responses, which it hasn't logged since structured records. It now names what each request's records carry: note path, model, timing, sizes, token counts and the error. It says that note content and generated metadata are not logged. (#363, #378)

### Fixed

- **CLI run ids are never reused.** `metadator:generate` drew ids from a generator that tolerates repeats. Two runs that drew the same id shared one entry, so `metadator:result` could return another note's result. Ids are now minted by the run store and never reissued in a session, even after a run drops out of memory. (#376, #388)

### Internal

- **One descriptor per field.** `FIELDS` declares each field's label, settings keys, schema description, toggle text, policy reason and choice part. The settings loader, the settings tab, the prompt, the tool schema, the pipeline, the CLI and `compare-models` all read it, and the parallel `FIELD_*_KEY` and `CHOICE_*` maps are gone. The refactor itself changes neither the saved `data.json` nor the settings tab; the tab's only changes in this release are the labels and the debug-logging text above. (#354, #355–#358, #384–#387)
- **Renames.** `MetadataTool*` is now `Metadator*`, `testDom.ts` is now `testDoubles.ts`, and the command and CLI shells are now `runCommand` and `runCliGenerate`. (#370, #389)
- **`bun run check` runs the test suite**, so `bun run build` does too. (#359, #371)
- **Smaller cleanups:**
  - the exhaustive truncate dispatch (#360, #374)
  - one `updateFrontMatter` branch (#369, #373)
  - the `Migration` type alias (#365, #375)
  - narrowed tool-use blocks and a tool schema checked against `Anthropic.Tool` (#364, #380)
  - `FieldValues` as the one name for the per-field record (#361, #381)
  - `errorMessage`, `errorFields` and `cachedFrontMatter` named once (#368, #382)
  - stale comments fixed (#367, #377)
- `main.js` shrinks from 437,433 to 436,084 bytes.
- `WALKTHROUGH.md`, `THEORY.md` and `CLAUDE.md` are brought current for the descriptor and the renames.

## 5.3.0

Metadator works with Claude Sonnet 5.5, offers Claude Haiku 5.5, sends effort `low` on every model that accepts it, and gives up on a stalled request sooner.

### Added

- **Claude Sonnet 5.5.** Choosing `claude-sonnet-5-5` failed every run, because the model rejects a forced tool call with a 400. It now takes the auto path, like Opus 5.5: tool choice `auto`, the tool instruction, 8192 tokens and effort `low`. (#341, #348)
- **Claude Haiku 5.5 in the model list**, in place of Claude Haiku 4.5. It costs a tenth as much per token and accepts a forced tool call. A saved `claude-haiku-4-5` is kept. (#341, #348)

### Changed

- **The forced path sends effort `low`.** Claude Sonnet 5, Opus 5 and Haiku 5.5 now send `output_config: { effort: "low" }`. On Sonnet 5, compared on 25 real notes, quality held, and median tokens and median latency were unchanged. Claude Haiku 4.5 and Sonnet 4.5 send no effort, because the API rejects it on them. Claude Sonnet 5 stays the default model. (#343, #344, #350)
- **Request timeout 60 s → 20 s**, from measured durations: the slowest of 40 calls took 6.1 s. With the SDK's two retries, a stalled call now holds the notice and the note's lock for about a minute instead of about three. (#345, #346)

### Fixed

- **`metadator:result` keeps a run's own error** when the note can't be read back afterwards, for example because it was moved or deleted during the call. The read's message used to replace the run's reason. (#337, #351)

### Internal

- Each model family (forced, auto, no effort) is declared once in the adapter, and a table maps model IDs to families, first match wins. (#340, #347)
- `bun run compare-models --effort <level>` overrides the family's effort for a comparison. The plugin never sets it. (#342, #349)
- The `willWrite` and `planUpdates` comments state the write rule as it stands since 5.2.0. (#336, #352)
- `main.js` grows from 437,004 to 437,433 bytes.
- `WALKTHROUGH.md` is brought current for the model families and the CLI error path.

## 5.2.0

Metadator can name what a note is, as `kind`, from a fixed list that always has an answer, and debug logging records what each call cost in tokens.

### Added

- **The `kind` field, a choice field that must answer.** It names what a note is from `kindValues`: `reference`, `writing`, `principle`, `config`, `project` and `log` by default. `journal`, `index` and `archive` are left out, because templates and archiving set them. Unlike `eyebrow`, the tool schema and the prompt offer no empty answer. When a kind that would have been written comes back empty or off the list, the other fields are still written, `kind` is not, and the run reports it with a notice from the command and an `error` from `metadator:result`. `enableKind` defaults to off and `kindPolicy` to `preserve`, so an upgrade changes nothing. (#322, #334)
- **Kind settings.** The settings tab gains a Kind group (toggle, field name, values, prompt) and a kind row under Write policy. (#334)
- **Token counts in the debug log.** With debug logging on, `claude_request_completed` carries `inputTokens` and `outputTokens`. So does `claude_request_failed` when a response arrived but failed validation. (#329, #334)

### Changed

- **A choice field never replaces an existing value off its list**, under either write policy. Under `regenerate`, a value the list does not hold, such as a template's `kind: journal` or an `eyebrow` typed by hand, is left as it is. (#334)
- **`metadator:result` reports more on a partial run.** An `error` from a run that reached the note now carries the note's fields as they stand after the run. A `dry-run` preview carries `unanswered` when `kind` came back without a listed value. (#334)
- **Settings schema 7 → 8.** The migration is a bump only: normalization fills the five kind keys with the field off. As with v7, a 5.1.0 install syncing the same `data.json` goes read-only instead of saving it back without them. Update every device. (#334)
- **`@anthropic-ai/sdk` 1.3.0 → 1.14.0.** (#326, #331)

### Internal

- `bun run compare-models` is the quality check. It takes any number of note paths, `--models` (any model IDs), `--settings` (a `data.json` read through `migrateSettings`) and `--fields`. It sends each note exactly as the plugin would, through `prepareContent` and `contentLimit`, prints median latency and tokens per model, and scores `kind` against a note's existing value. (#332, #333, #334)
- bun fmt's settings move from `.prettierrc.json` and `.prettierignore` to `[fmt]` in `bunfig.toml`. (#330)
- Dev tooling: `@biomejs/biome` 2.6.10, `@types/bun` 1.4.5, `@types/node` 26.6.11, `obsidian` 1.16.0. (#326, #331, #335)
- `main.js` grows from 377,985 to 437,004 bytes.
- `WALKTHROUGH.md` is regenerated for the kind field and the shared content preparation.

## 5.1.0

Metadator can name a note's form from a fixed list, and `metadator:generate` answers before the Obsidian CLI stops listening.

### Added

- **The `eyebrow` field, the first choice field.** It names a note's form from a fixed list, `eyebrowValues` (default `Poem`, `Fiction`, `Quotation`), and writes nothing when none applies, as for an essay. Its tool schema property is an enum of the listed values plus `""`, the "none" answer. A listed value is written; none, a missing value or an off-list one (a case mismatch such as `poem` included) is never written and never fails the other fields. `eyebrowPolicy` defaults to `preserve`, and `enableEyebrow` defaults to off, so an upgrade changes nothing. With eyebrow on, a note without one is never `already_populated`, so every run on it makes a billed call. (#308, #321)
- **Eyebrow settings.** The settings tab gains an Eyebrow group (toggle, field name, values and prompt, with the values edited as one comma-separated line) and an eyebrow row under Write policy. The list is trimmed and de-duplicated, and falls back to the default when it is empty, longer than 20 values or holds a value over 50 characters. (#321)
- **`metadator:result id=` CLI verb.** It prints `{"status":"running","id"}` until a started run finishes, then that run's final JSON plus `id`. Runs are kept in memory, the last 50; a reload forgets them. (#323, #324)

### Changed

- **`metadator:generate` answers at once.** The Obsidian CLI stops waiting for a handler after roughly 10–20 ms, so a generation's output never arrived. When no API call is needed (every field off, no path, no such file, `not_markdown`, `no_api_key`, `already_populated`) it prints the final JSON immediately and starts nothing; otherwise it prints `{"status":"started","id","file"}`, and `metadator:result` reads the outcome back. A caller that parsed `metadator:generate`'s output must now poll `metadator:result`. (#323, #324)
- **Settings schema 6 → 7.** The migration is a bump only: normalization fills the eyebrow keys with the field off. As with v4 to v6, a 5.0.0 install syncing the same `data.json` goes read-only instead of saving it back without them. Update every device. (#321)
- The CLI output's read-back fields now include `eyebrow` beside `title` and `description`. (#321)

### Internal

- Fields are declared once in `settings.ts` (`METADATA_FIELDS`, a key map per setting, and `CHOICE_VALUES_KEY` for choice fields), and the prompt, tool schema, validation, `shouldGenerate`, the write plan, the CLI read-back and the field-name collision rule loop over them. (#321)
- The pre-call skips are one synchronous `skipBeforeCall`, shared by `generateMetadataForFile` and the CLI's immediate answer; `generateForPath` is replaced by `generate`. (#324)
- A lock comment named the removed folder run; it now names the CLI. (#320)
- `main.js` grows from 374,096 to 377,985 bytes.
- `WALKTHROUGH.md` is regenerated for the declared fields, the choice field and the split CLI.

## 5.0.0

Metadator now does one note at a time and two fields, description and title. The folder run and tag generation are removed, and `metadator:generate` can preview a run without writing.

### Breaking Changes

- **The recursive folder run is gone.** The "Generate metadata (recursive)" file-menu item, its confirm, progress and summary modals, and the outer retry schedule and halt policy are removed. The command and `metadator:generate` remain, and rely on the SDK's own retries as before (`SDK_MAX_RETRIES = 2`). The `maxBulkFiles` setting goes with it; a stored value is dropped on the next save. (#311, #312)
- **Tag generation is gone.** Tags leave the prompt, the `submit_metadata` tool schema, the writes and the CLI's JSON output. A note's existing `tags` are left alone: the plugin neither reads nor writes the field. (#310, #313)
- **Settings schema 5 → 6.** The migration deletes `tagsFieldName`, `enableTags`, `tagsPolicy` and `tagsPrompt`. As with v4 and v5, the bump makes a 4.x install syncing the same `data.json` go read-only instead of saving the tag keys back. Update every device. (#313)
- **A plaintext API key is no longer moved into the keychain.** The one-time migration from 4.0.0 is removed. A plaintext `anthropicApiKey` in `data.json` is still dropped on the next save, never written back; enter the key in Settings → Keychain on each device. (#316, #317)

### Added

- **`dry-run` for `metadator:generate`.** It runs the same guards, lock and API call, then prints `{status: "preview", file, title?, description?}` with only the fields a run would write, and writes nothing. The call is still billed. Every write is now decided before any is made, so a preview and a real run cannot disagree. (#314)

### Internal

- `bun run build` installs `main.js` and `manifest.json` into the vault through `OBSIDIAN_DEPLOY_DEST` in `.env.local`, and the separate `deploy` script is gone. `main.js` is gitignored and no longer tracked; the release attaches a fresh build. (#315)
- `main.js` shrinks from 387,076 to 374,096 bytes.
- Dev tooling: `@types/node` 26.6.6. (#318)

## 4.2.0

Tags and description can be switched off, the way title already could.

### Added

- **`enableTags` and `enableDescription` settings.** Each sits beside `enableTitle`, and all three default on, so an upgrade changes nothing. A field that is off is absent from the prompt and the `submit_metadata` tool schema, is not validated as required, and is never written; an existing value in the note is left as it is, not deleted. The folder run's pre-scan ignores a disabled field, so a note missing only that field no longer counts as one that will change, and the confirm dialog lists policies only for the enabled fields. In the settings tab, turning a field off greys out its field name, prompt and write policy. (#305)
- **All three fields off is refused up front.** The command and the folder action show a notice naming the three settings, and `metadator:generate` returns an error with the same text; none of them calls the API. (#305)

### Changed

- **Settings schema v5.** The migration adds `enableTags` and `enableDescription`, both on. The bump is what matters, as with v4: a v4 build on another device syncing `data.json` would otherwise save it back without the new keys, and tag generation would silently turn back on. Seeing a newer version, that build goes read-only instead. (#305)
- **The field-name collision rule covers every disabled field, not only title.** Only the enabled fields' names must differ; a disabled field whose name collides is reset to its default on load without touching the names in use. (#305)
- The title write policy is now grayed out in the settings tab when title generation is off, like its field name and prompt. (#305)

## 4.1.1

The Anthropic SDK moves to its first major release, which pins a newer API version. Nothing Metadator sends is affected.

### Changed

- **`@anthropic-ai/sdk` 0.135.0 → 1.3.0.** Requests now go out with `anthropic-version: 2026-10-21` instead of `2023-06-01`. That API version rejects `temperature`, `top_p` and `top_k`; the adapter sends none of them. A live `bun run compare-models` run on the built-in sample note returned tags, description and title from `claude-sonnet-5`, `claude-opus-5`, `claude-fable-5-1` and `claude-haiku-4-5`. `main.js` grows from about 352 KB to 385 KB, the growth inside the SDK. (#302, #303)

### Internal

- Markdown is formatted and checked with `bun fmt` instead of Prettier; it reads the existing `.prettierrc.json` and `.prettierignore`, and `prettier` leaves `devDependencies`. (#300, #301)
- Dev tooling: `@biomejs/biome` 2.6.3, `@types/bun` 1.4.4. (#303)

## 4.1.0

Automation can now run Metadator on a named note, and settings synced from another device take effect without a restart.

### Added

- **`metadator:generate` CLI handler.** `obsidian metadator:generate path="Inbox/Note.md"` runs the single-note path on the named file and prints one JSON object: `status` (`changed`, `skipped` or `error`), `file`, a `reason` when nothing changed, and the note's `title`, `description` and `tags` as read back from disk after the run. One file per call; bulk runs stay in the folder menu. (#291)

### Fixed

- **Settings synced from another device are adopted live.** Before this, a running plugin kept its old settings until restart, and its next save wrote that stale copy back over the synced file. Now the synced file is reloaded without a write: a save still pending from an edit on this device is dropped rather than flushed, and an open settings tab re-renders. A file from a newer plugin version blocks writes exactly as at startup. (#292)

### Changed

- The bulk modals' warning and error text is styled through `setCssStyles` with theme variables instead of direct `.style` assignments. (#292)

### Internal

- CI, release and Dependabot workflows removed; the local gate (`bun run build`, `bun test`, a clean `main.js` diff) is the only check, and releases go through the release skills. (#294, #295)
- Type-checking uses `bun --check` instead of `tsc --noEmit`. (#296)
- `@anthropic-ai/sdk` 0.131.0 → 0.135.0, which adds `@opentelemetry/api` as a dependency; `main.js` grows from about 249 KB to 350 KB, nearly all of it inside the SDK. Dev tooling: `obsidian` 1.14.4 (types only; `minAppVersion` stays 1.13.0), `@types/bun` 1.4.3, `@types/node` 26.6.5, `prettier` 3.9.10.

## 4.0.0

The API key leaves plaintext `data.json` for Obsidian's keychain, and the settings tab is rebuilt on Obsidian's declarative settings API. Both need Obsidian 1.13.0, so they ship together.

### Breaking Changes

- **`minAppVersion` is now 1.13.0**, up from 1.4.4. The keychain (`SecretStorage`) and the declarative settings tab both first shipped in 1.13.0. (#281, #282)
- **The API key lives in Obsidian's keychain, not in `data.json`.** Settings now store only the ID of a keychain secret; the key itself is read from the keychain each time a command runs and is never saved. On first load, a plaintext key in `data.json` moves into the keychain as `anthropic-api-key` — or `metadator-anthropic-api-key` if another plugin already keeps a different key under that name — and the plaintext is dropped. (#281)

  **Each device needs the key once.** A secret's _name_ syncs with `data.json`, but its _value_ stays in the keychain of the device that stored it. On every other device, add the key in Settings → Keychain under the name the API key row shows. The row says which secret it uses and whether this device has it. (#289)

- **Settings schema 3 → 4.** The migration changes nothing; the bump exists so that a 3.x install syncing the same `data.json` goes read-only instead of saving the file back without the secret's ID. Update every device. (#281)

### Added

- **Claude Opus 5.5** (`claude-opus-5-5`) works. It rejects a forced `tool_choice`, so it now takes the `auto` tool-choice path, with the larger token budget its always-on thinking needs. Before this, every request with it selected failed with a 400. (#278)

### Changed

- **The settings tab is declarative.** Rows sit in five groups — Anthropic API, Write policy, Tags, Description and Title — and dependent rows disable when their toggle is off. (#282)
  - Invalid input shows an inline message instead of a notice that snapped the field back, so a half-typed value is no longer reverted before you finish typing. (#203)
  - The model saves on each well-formed id, not on blur; a partial id is never stored.
  - The two counts are number fields with the same bounds as before. (#184)
  - A title field name that collides with another field is refused even while titles are off. (#248)
  - Every edit is normalized exactly as a reload would normalize it: field names are trimmed, and an emptied prompt reverts to its default. (#186)

### Internal

- Build uses `bun build` directly; CI, release and Dependabot workflows adopted from the plugin template. The release workflow checks the tag against all three version files and the committed `main.js`, and CI rebuilds and commits `main.js` on Dependabot PRs. (#274, #285)
- TypeScript tightened to the workspace standard, including `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes`. (#276, #288)
- Prettier declared for markdown and checked in the gate. (#287)
- `@anthropic-ai/sdk` 0.128.0 → 0.131.0, plus dev tooling (`@biomejs/biome` 2.5.15, `@types/node` 26.6.4).

## 3.0.1

### Fixed

- **`minAppVersion` is now 1.4.4**, up from 1.4.0. Every frontmatter write goes through `app.fileManager.processFrontMatter`, which first shipped in Obsidian 1.4.4, so on 1.4.0–1.4.3 the plugin installed and then failed at the first write. Nothing else the plugin calls needs more than 1.4.4. (#270, #272)

### Internal

- `@anthropic-ai/sdk` 0.125.0 → 0.128.0, plus dev tooling (`@biomejs/biome` 2.5.14, `@types/node` 26.6.2).

## 3.0.0

Twenty-four issues from the 2.5.0 audit passes, across six milestones. The headline is that the write policy is now per field, which is what makes a sprawling tag list fixable without rewriting every title.

### Breaking Changes

- **`updateMethod` is replaced by three per-field write policies.** One setting governed `tags`, `description` and `title`, and the three are not alike. A user with sprawling tags had two choices and neither worked: `preserve_existing` never rewrote a populated field, so tags could not be cleaned; `always_regenerate` _appended_ tags — never replacing them — while overwriting every title unconditionally. On a large vault that silently rewrites the public identity of everything already published. (#252, #230)

  **Settings migrate automatically** (schema 2 → 3, the `updateMethod` key is removed):

  | Was                 | tags             | description  | title        |
  | ------------------- | ---------------- | ------------ | ------------ |
  | `preserve_existing` | `preserve`       | `preserve`   | `preserve`   |
  | `always_regenerate` | **`regenerate`** | `regenerate` | `regenerate` |

  **`always_regenerate` users: read this one.** Your tags move to `regenerate`, not `merge`. A run can now **remove** a tag, where append never could — that is the fix, but it is a real change to what happens to your notes on the next run. Choose `merge` in Settings → Metadator if you want the old add-only behavior back.

  New installs default to `regenerate` for tags and description, and **`preserve` for title** — a title is often kept in sync by another plugin or relied on by a publisher, where a silent rewrite changes a note's public identity.

- **`submit_metadata` returns tags as an array** rather than one comma-separated string, bounded to 12 per response. A comma inside a tag no longer silently splits it in two. Affects nothing user-facing except that the default tags prompt drops the clause that existed to work around it; saved prompts are untouched.

### Added

- **Regeneration reconciles instead of redrawing.** Frontmatter is stripped before a request, so the model never saw the tags it was replacing and every run was an independent draw from the body — which is why lists grew without bound, and why a naive replace would have churned between near-synonyms like `review` and `book-review` instead of converging. The note's current tags are now sent in their own block, with the model asked to keep what still fits, drop what no longer does, and prefer an existing tag over a near-synonym of it. (#251)

### Changed

- **The bulk confirm dialog shows the write policy** on its own line. Since tags can now be removed and titles overwritten, what a folder run will do to existing values is the thing worth reading before approving hundreds of billed calls.
- **`maxBulkFiles` is enforced where the work happens.** It existed only as a disabled button in the confirm modal, so anything reaching the folder run another way bypassed it silently. The run now refuses above the cap unless the override was actually ticked — and the settings copy calls it a confirmation gate rather than a hard limit, which is what a checkbox-liftable limit is. (#238)
- **Cancelling a bulk run is immediate.** The retry backoff was a polling loop, so cancelling during a 30-second wait took up to a poll interval to register. (#231)
- **The README describes the plugin that ships.** It claimed there was no folder mode — there has been one since 2.4.0 — and described a JSON-return prompt where the code uses a forced structured tool call. The privacy section also understated what leaves the vault. (#243, #244)

### Fixed

- **One failed frontmatter write produced four notices**, and the last called it an "Unexpected error" — the wording reserved for an unknown API failure, sending the user to check an API key that was fine. Now one notice, correctly worded. (#239)
- **The single-note command was silent when it wrote nothing.** Four of six outcomes produced no notice, no log and no modal, which is indistinguishable from a broken hotkey — including the case where a request went out, was billed, and returned nothing usable. Every outcome now says something, and that one says the request was billed. (#237)
- **A field-name collision reset settings it had no reason to touch.** With title generation off, `titleFieldName` is inert — but a stale value there failed the distinctness check at load, and the reset destroyed the tags and description field names alongside it, silently. Only names actually in use are compared now, and both reset paths warn. (#248)
- **A file skipped because another run held its lock** was reported in the bulk summary as an ordinary skip, indistinguishable from one already populated — while the single-note path had always surfaced it. They mean opposite things: one is the expected no-op, the other is a note that still needs a run. (#232)
- **An off-schema `title` could fail a whole generation.** With title generation off, a non-string `title` volunteered by the model threw an error that discarded the tags and description that arrived correctly. (#250)

### Internal

Twelve refactors with no user-visible effect, listed for the record: test files renamed to name their sources so the auto-test hook stops reporting false greens (#247); settings enumerations collapsed onto their label records (#241); the retry policy expressed as one table and moved to an Obsidian-free module (#233, #242); the bulk run reduced to a single cancellation channel (#231, #249); `FileResult.reason` made a closed union so outcomes can be told apart by type rather than by prose (#234); the settings load/save decision extracted so the guard against clobbering a newer install's settings is finally testable (#245, #235); and five mechanical deletions (#229, #236, #240, #246, #250).

Tests went from 363 to 425.

## 2.5.0

Six milestones of code-audit work: 44 issues from the 2.4.0 audit, plus the default prompts and two issues found while reviewing the fixes.

### Added

- **Bulk runs now stop when the failure is systemic rather than per-file.** Previously every error was isolated, so an invalid or revoked API key on a 500-note folder run made ~500 doomed round-trips and produced ~500 near-identical summary rows before the user learned the key was bad — the first failure already proved the run could not succeed. A run now halts immediately on an authentication error, and after five consecutive failures of the same kind otherwise. The summary gains a third state, "Stopped early", distinct from both a completed run and a user cancellation, and names what to go and fix. (#172)
- **Network failures are retried instead of failing a note outright.** A connection drop or request timeout was classified alongside ordinary API errors and got no retry at all, so a momentary Wi-Fi blip permanently failed whatever note was in flight. Connection errors now retry on a shorter schedule than throttling does, and halt the run after two consecutive rather than five — a hung socket burns the full request timeout on each of the SDK's internal attempts, so patience is far more expensive for this kind of failure than for a rate limit. (#180, #221)
- **Frontmatter field names are checked for collisions**, at both the settings UI and on load. Setting two of the three to the same key silently destroyed data in the user's notes: tags was written as an array, then the description overwrote the same key with a string, and the run reported success. On load, a collision resets all three to their defaults. (#200)

### Changed

- **Default prompts for tags, description and title have been rewritten.** The old ones leaned on adjectives a model cannot check itself against ("concise but useful", "minimal adjectives"). Tags now ask for one note-kind tag from a fixed list plus topical tags, and state the two constraints the plugin depends on — no leading `#`, no comma inside a tag, since tags arrive as one comma-separated string. Titles specify sentence case and no surrounding quotation marks.

  **Existing users are unaffected.** Saved prompts are kept; the new defaults apply to new installs and to any field you clear.

- **YAML frontmatter no longer counts against the content token limit.** A note with many properties or a long existing tag list spent its whole budget on YAML before any prose was considered, and under the `heading` strategy that YAML was handed to the model inside a "Body:" section as though it were prose. (#164)

  **Behavior change:** more of your prose now fits under the same `contentTokenLimit`.

- **The large-batch warning counts differently, and higher.** It triggered on every scanned markdown file rather than on the files that will actually change, so a folder of 500 already-tagged notes with three to generate raised an alarm while 90 notes all needing generation raised none. The quoted call volume now includes retries — both the plugin's and the SDK's — so it states a real ceiling rather than the best case. Expect a number roughly 3× what the old copy showed for the same folder. (#169, #157)

- **Settings fields commit when you leave them, not on every keystroke.** Clearing a numeric field is the first keystroke of almost every edit, and an empty box is invalid — so changing 500 to 300 used to fire a warning and snap the old value back before you typed a digit. Text and prompt fields now debounce their save instead of writing the whole settings file on each character. (#203, #177)

### Fixed

- **`0` and `false` were treated as empty frontmatter values.** Under `preserve_existing` a note with `title: 0` was judged to need generation, sent to the API, and then had that value overwritten by the write-time re-check — the exact outcome that re-check exists to prevent. Silent loss of user data under the policy that promises not to touch populated fields. (#201)

  **Behavior change:** the bulk confirm dialog's "will change" count may drop for vaults containing such notes. That is the correction.

- **The `keep` write method wrote.** It filled the field whenever it was absent at write time — which, since `keep` is only chosen for a field that was populated when the decision was made, can only mean the user deleted it during the request. The plugin restored what they had just removed and counted the file as changed. Keeping a field also no longer opens the file at all, so it no longer bumps the note's modification time or fires a vault change event. (#202, #185)

- **Fenced code blocks were read as document structure.** Under the `heading` truncation strategy, a `#` comment inside a fenced code block was taken for a markdown heading, added to the outline, and flipped paragraph capture so the following line of code was captured as prose. (#166)

- **Soft-wrapped paragraphs were cut at their first line.** The `heading` strategy captured one physical line per section, so every continuation line of a paragraph was dropped from the outline even when the whole paragraph fitted under the cap. (#167)

- **Notes with no headings produced an empty `Outline:` wrapper** around their content instead of a plain truncation. (#168)

- **A model returning only punctuation for tags wrote an empty array** into frontmatter where none existed, and reported success for content that did not exist. (#161)

- **Titles that merely open and close with quoted phrases were mangled.** `"Hello" and "Goodbye"` lost its outer characters and ended up with unbalanced quotes. (#206)

- **Note content could close the prompt's `<article>` wrapper** and have everything after it read as instructions rather than as the article. The wrapper now carries a per-request tag the note cannot guess. The exposure was bounded — the only tool available is metadata submission — but notes are routinely clipped from the web or synced from shared vaults, and folder runs process them unattended. (#204)

- **A response truncated at the output token limit was accepted silently**, writing an incomplete description to frontmatter with no indication anything had been cut. (#174)

- **On older mobile WebViews the token counter merged across script boundaries.** The fallback regex consumed a Latin word run straight through into adjacent CJK characters — `hello你好world` counted as one token instead of four — silently undercounting any bilingual note. (#162)

- **The recursive folder action had no error handling.** Obsidian does not await that handler, so any unexpected failure was an unhandled promise: no notice, no log, and a menu item that appeared to do nothing when clicked. (#171)

- **Overlapping generation on one note is now prevented.** A double-triggered command, or the single-note command used on a file a folder run was already processing, made two separately billed API calls whose final result depended on which write landed last. (#173)

- **Each bulk run leaked an abort listener** onto a signal that lives for the whole plugin session, along with the closure holding that run's state. (#199)

- **The bulk summary's error list is grouped and capped.** It rendered one row per failed file with no limit, synchronously on the UI thread, so a systemic failure over a large batch meant thousands of near-identical DOM nodes and a visible stall. (#183)

- **Whitespace-only frontmatter field names were accepted** by the settings UI, appeared to stick, produced a malformed YAML key, and then reverted on the next plugin load. (#186)

- **`maxBulkFiles` and `contentTokenLimit` had no upper bound**, so an all-digit paste became a precision-lossy number that still passed validation — defeating the purpose of a setting whose entire job is to be a hard limit. The API key field was likewise unbounded and would persist an accidental paste of an entire file. (#184, #158)

### Internal

- One Anthropic client is now cached per API key rather than constructed per request and per retry, so a folder run keeps its connection pool instead of paying TLS setup for every note. (#207)
- Note content is read through the vault cache rather than from disk. (#205)
- The test suite is now type-checked. It had been excluded from `tsconfig.json`, which let three genuine typing errors reach a green CI during this work. (#223)
- Dead code removed: `content/types.ts`, the `metadata.ts` re-export layer, `splitIntoTokens`, `PresentationMode`, `WritePolicy` and its two mapping functions, the `updateFrontMatter` overloads, and a duplicated `isAbortError`. (#208–#215, #159, #160, #163, #210, #211)
- `walkthrough.md` regenerated for the current source, and a new `THEORY.md` records which mechanisms are load-bearing and why.

## 2.4.0

### Fixed

- Truncation silently deleted every character the token regex did not recognize. `TOKEN_REGEX` matched CJK, word runs, nine punctuation marks and `\n` and nothing else, so emoji and ordinary markdown syntax (`* _ ` [ ] ( ) - : | ...`) matched no alternative: they were absent from the token count, and because the truncation functions rebuilt their output by re-joining matched tokens rather than slicing the source, they were also dropped from the text sent to the API. `# Title\n\nThis is **bold** and _italic_ ...`truncated to`# Title\n\nThis is bold and...`. Tokens now carry source offsets and truncation slices the original string, and a `\S` catch-all makes every non-whitespace character count. (#179, #182)

  **Behavior change:** notes with heavy markdown or emoji now report a higher token count than before — a more accurate one. If you set `contentTokenLimit` by trial and error against the old undercount, less prose will fit under the same limit. Spaces and tabs are still uncounted, matching how real tokenizers absorb whitespace into the following word; `joinTokens` is gone, since nothing reconstructs text from token strings any more.

- A frontmatter write that threw was indistinguishable from "this note needed nothing": `writeField` returned `false` for both, so a file whose every write failed came back as `{kind: "skipped", reason: "no changes"}`. In bulk runs the per-field notice is suppressed, so the summary counted such a file as skipped even though the API had been called and billed; in the single-note flow `"skipped"` produces no final notice at all. Write failures are now tracked separately and reported as `kind: "error"`, naming the fields that failed and whether others were written. (#187)
- Under `preserve_existing`, a field the user typed into while a generation request was in flight could be silently overwritten by the model's output. The write decision was made from a `metadataCache` snapshot taken before the request, which can run for up to `REQUEST_TIMEOUT_MS`, and then applied unconditionally at write time. The emptiness check now happens inside `processFrontMatter`, against the live frontmatter, via a new `update_if_empty` adapter method. `always_regenerate` still overwrites, as intended. (#178)

## 2.3.1

### Added

- `bun run compare-models` dev script: sends the same note content to the live API once per configurable model and prints tags/description/title side by side for manual comparison.

### Fixed

- `src/metadata.ts` had a module-level `import { Notice } from "obsidian"`, but the `obsidian` package ships type declarations only — no runtime module exists outside Obsidian itself, so importing anything from `metadata.ts` (even the fully pure `buildPrompt`) crashed when run standalone via `bun run`. Extracted `buildPrompt`, `parseTags`, and `PromptParts` into a new Obsidian-free module, `src/prompt.ts`; `metadata.ts` re-exports them for backward compatibility.

### Internal

- Fixed a pre-existing lint warning (`useOptionalChain` in `src/adapters/claude.ts`) and migrated `biome.json`'s deprecated `linter.rules.recommended` field to `linter.rules.preset`.

## 2.3.0

### Changed

- Default and selectable Claude models updated to the current generation: `claude-sonnet-5`, `claude-opus-5`, and the undated `claude-haiku-4-5` alias, replacing the pinned Sonnet 4.6 / Opus 4.6 / dated Haiku 4.5 IDs. A new settings-schema migration (v1 → v2) rewrites existing users' stored model selection automatically.

### Internal

- Dependency bumps: `@anthropic-ai/sdk` 0.111.0 → 0.115.0, `@biomejs/biome` 2.5.4 → 2.5.7, `@types/node` 26.1.1 → 26.1.2. Also fixes `bun.lock` having drifted out of sync with `package.json`'s `^0.115.0` range for `@anthropic-ai/sdk` (still pinned at 0.111.0) since a prior dependency-bump PR never regenerated the lockfile.

## 2.2.0

### Added

- Hard cap on bulk-run files-that-will-change with an explicit override checkbox in the confirm modal, so a misconfigured `updateMethod` cannot silently rewrite hundreds of notes (#114).
- Structured debug logging with per-file correlation IDs. When `debugLogging` is on, the request path emits JSON records (`event` + context) instead of prose, and a fresh `requestId` is minted per `addMetadataWithClaude` invocation so retry attempts and write-failure logs correlate to the API call that produced them (#120).
- Versioned settings-schema framework: every saved data file now carries `schemaVersion`, and migrations live in an ordered `MIGRATIONS` map keyed by the version they produce. Loading a future-version data file no longer clobbers it — the plugin loads defaults, surfaces a Notice, and refuses to save until the user resolves the mismatch (#121).

### Fixed

- Bulk retry delays are now jittered to `[0.5x, 1.5x]` of the base schedule and honor the SDK's `Retry-After` header (capped at 2x the scheduled base) so synchronized retry storms across parallel clients are avoided and a misbehaving header can't stall a long bulk run (#122).
- Token regex now matches non-Latin, non-CJK scripts (Cyrillic, Arabic, Devanagari, etc.) instead of dropping them from the count, fixing truncation budgets for those notes (#119).
- Prompt-side validation runs before the API call, and tool-use input parse failures surface as a clear error instead of a silent skip (#123).
- Loaded settings are validated at the trust boundary; malformed values fall back to defaults instead of poisoning later runs (#115).
- In-flight metadata generation aborts when the plugin unloads, with cancellation semantics refined so a Cancel that lands between progress and the API call skips cleanly (#113).
- Explicit timeout and request options on every Claude API call so a hung connection cannot block the command indefinitely (#110).

### Internal

- `@anthropic-ai/sdk` boundary is now enforced by a Biome `noRestrictedImports` rule — only `src/adapters/claude.ts` may import the SDK; other modules consume the typed wrapper (`callClaudeForMetadata`, `ClaudeApiError`) (#141).
- Refactors: structured tool-use response and adapter error taxonomy (#112, #118), `addMetadataWithClaude` boolean-flag parameters replaced with an options object (#117), `bulkModals.ts` split into per-modal files (#124), `utils.ts` split into focused modules (#111), `migrateSettings` extracted into `src/settingsMigrate.ts` (#139), settings options deduplicated and validation types tightened, per-helper test duplication trimmed in `metadata.test.ts` (#140).
- Risks of `dangerouslyAllowBrowser` documented in the Anthropic client adapter.
- Dependency bumps: `@anthropic-ai/sdk` 0.90.0 → 0.91.1, `@biomejs/biome` 2.4.12 → 2.4.13, `@types/bun` 1.3.12 → 1.3.13, `typescript` 6.0.2 → 6.0.3.

## 2.1.0

### Added

- Bulk metadata generation via right-click on a folder in the file explorer. Runs the existing per-note generator sequentially over every `.md` descendant, with a confirmation modal showing pre-run counts, an in-run progress modal with Cancel, and a summary modal listing changed / skipped / errored / remaining counts plus per-file error details. Warns when the batch exceeds 100 notes; no hard cap.
- Retry-with-backoff (2s / 8s / 30s) on `RateLimitError` and `InternalServerError` during bulk runs. Cancel is responsive during backoff — the sleep polls the abort flag every 100ms.

### Internal

- Extracted `generateMetadataForFile` worker from `generateMetadata`; the single-note command now wraps the worker. Behavior-preserving for single-note runs.
- `shouldGenerate` helper exported for pre-run classification without API calls (used by the bulk confirm modal).
- `runBulk` / `runFileWithRetry` guard `shouldAbort` at the top of every attempt, so a Cancel that lands between `onProgress` and the API call skips the file instead of burning a call.

## 2.0.2

### Fixed

- `updateFrontMatter` silently ignoring `append` when value was not an array; narrowed types so the combination is unrepresentable (#103)
- `truncateHeading` body section using a meaningless offset into the token stream, causing body to duplicate or skip source content; now tracks the consumed source position explicitly and omits the body when it renders empty (#102)
- `hasChanges` false-positive when every tag returned by Claude was already present; `updateFrontMatter` now returns whether the frontmatter was actually mutated and the success notice fires only on real changes (#100)

### Internal

- `@anthropic-ai/sdk` 0.89.0 → 0.90.0
- `softprops/action-gh-release` v2 → v3

## 2.0.1

### Changed

- Extract `MAX_RESPONSE_TOKENS` constant; move Anthropic error-notice mapping out of `callClaude` and into the orchestration layer
- Normalize `(app, file, ...)` parameter order across `updateFrontMatter` and `addMetadataWithClaude`
- Collapse duplicated tags/description/title update blocks into a single apply loop
- Replace hardcoded deploy path with `$OBSIDIAN_METADATOR_DEST` env var

### Removed

- Pre-2.0 settings migrations (`force`, `update_all`, `no-llm`, `empty_only`, `maxTokens`); sonnet/opus model renames retained
- `claude-code-review` workflow

### Added

- `THEORY.md`

### Internal

- Dependency updates: `@anthropic-ai/sdk` 0.82.0 → 0.89.0, `@biomejs/biome` → 2.4.12, `@types/bun` → 1.3.12, `@types/node` → 25.6.0

## 2.0.0

### Breaking Changes

- Rename `maxTokens` setting to `contentTokenLimit`
- Refactor API call signatures (system message + XML delimiters)

### Added

- Privacy notice about content sent to Anthropic API
- Debug logging toggle for prompt and response inspection
- Integration tests, callClaude error handling tests, settingsTab validation tests

### Fixed

- Respect `updateMethod` for tags instead of always appending
- Resolve `truncateHeading` body duplicating outline content
- Revert `isDesktopOnly` to false
- Implement actual file watching in build script
- Include test files in type checking
- Add types to tsconfig for TypeScript 6 compatibility

### Changed

- Use system message and XML delimiters in API call
- Extract `writeField` helper from repeated try/catch blocks
- Simplify API key check and `contentStr` variable

### Internal

- Update CLAUDE.md, document token regex rationale
- CI workflows, dependency updates

## 1.2.0

### Features

- Add Claude 4.6 models (Sonnet, Opus) and update default model
- Add unit tests for all pure functions (94 tests)
- Add Claude Code automations (auto-test hook, /release and /deploy-test skills)

### Fixes

- Replace greedy JSON regex with multi-match strategy for reliable response parsing
- Fix truncateHeadTail edge cases (slice(-0), early-return when limit >= length)
- Fix joinTokens spurious space after newline
- Resolve race condition and parsing bugs in metadata generation
- Harden parseMetadataResponse with null-safety and code-fence stripping
- Fix error handling flow (callClaude re-throws, addMetadataWithClaude catches)
- Guard ellipsis in all truncation functions

### Refactoring

- Extract pure functions for testability
- Simplify resolveUpdateMethod to delegate to isEmptyValue
- Clarify update method with intent-based naming (always_regenerate / preserve_existing)
- Simplify keep-method guard in updateFrontMatter

### Chores

- Converge repo structure, CI, and build config to canonical pattern
- Update dependencies (@biomejs/biome, @types/node, obsidian, typescript)
- Update LICENSE to MIT with current copyright
- Standardize tsconfig to ESNext
- Add CHANGELOG.md, deploy script, validation improvements

## 1.1.0

### Refactoring

- Remove custom metadata and extract tags functionality
- Simplify to core metadata generation workflow

## 1.0.0

Initial release. Automatically generate metadata for Obsidian notes using AI.
