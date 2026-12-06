import type { App, TFile } from "obsidian";
import {
  ClaudeApiError,
  callClaudeForMetadata,
  type MetadataFields,
  type TokenUsage,
} from "./adapters/claude";
import { updateFrontMatter } from "./adapters/frontmatter";
import { contentLimit, getContent } from "./content/getContent";
import { isEmptyValue } from "./emptyValue";
import {
  FrontmatterWriteError,
  isAbortError,
  UnansweredChoiceError,
} from "./errors";
import { acquire, release } from "./inFlight";
import { logDebug, logError, newRequestId } from "./logger";
import { buildPrompt } from "./prompt";
import {
  choiceValues,
  enabledFields,
  FIELD_NAME_KEY,
  FIELD_POLICY_KEY,
  METADATA_FIELDS,
  type MetadataConfig,
  type MetadataField,
  requiresChoice,
  type WritePolicy,
} from "./settings";

// "Starts with a quote and ends with a quote" is not the same as "is quoted".
// A title that merely opens and closes with quoted phrases satisfied the old
// test and lost its outer characters: `"Hello" and "Goodbye"` became
// `Hello" and "Goodbye`, leaving unbalanced quotes in the note (#206).
//
// The interior check is what separates the two cases. A genuinely wrapped
// title has no further copy of its own delimiter inside it, so `"It's here"`
// still unwraps — the delimiter is `"` and the interior only holds `'`.
//
// An apostrophe inside a word is not a delimiter, so it does not count: that
// keeps `'It's a Wonderful Life'` unwrapping.
//
// What is left is genuinely ambiguous. `"The "Great" Gatsby"` is wrapped and
// `"Hello" and "Goodbye"` is not, and nothing about their shape distinguishes
// them. Both are left alone, because a stray pair of quotes is cosmetic while
// slicing characters off a title the user then has to repair is not.
export function stripSurroundingQuotes(str: string): string {
  const trimmed = str.trim();
  if (trimmed.length < 2) return trimmed;
  const first = trimmed[0];
  const last = trimmed[trimmed.length - 1];
  if ((first === '"' || first === "'") && first === last) {
    const inner = trimmed.slice(1, -1);
    const significant =
      first === "'" ? inner.replace(/(\p{L})'(\p{L})/gu, "$1$2") : inner;
    if (!significant.includes(first)) return inner;
  }
  return trimmed;
}

// Why a file was passed over. A closed union, not prose: six of these mean
// materially different things to a user, and two are load-bearing —
// "nothing_written" is the only skip that follows a *billed* API call, and
// "locked" is the only one that means "try again in a minute". Recovering that
// from a sentence meant an exported string constant compared with === , which
// is a missing case in the union wearing a disguise, and it only ever scaled
// to the one case someone needed (#234).
//
// The rule this encodes: prose may be displayed, never matched.
export type SkipReason =
  | "not_markdown"
  | "no_api_key"
  | "already_populated"
  | "cancelled"
  | "locked"
  | "nothing_written";

// Whether a field would be written, given the note's frontmatter. An empty
// field is written. A populated one is kept under `preserve` and replaced
// under `regenerate` — unless it is a choice field holding a value off its
// list, which is kept under either policy (#334). Such a value was set by
// something the list leaves out on purpose, like kind's journal, index and
// archive, which templates and archiving set (#322); the model can only answer
// from the list, so regenerate would otherwise turn every journal into a log.
//
// The one answer, asked by shouldGenerate before the call, by planUpdates
// after it, and by the unanswered-choice check. If they disagreed, a call
// would be billed and nothing written from it, or a field reported unanswered
// that would never have been written. Each caller asks only about enabled
// fields, so a disabled one is never written. A note where no enabled field
// would be written is not worth a call, and with every field off no note is,
// so no entry point reaches the API (#305).
function willWrite(
  field: MetadataField,
  settings: MetadataConfig,
  frontMatter: Record<string, unknown>,
): boolean {
  const existing = frontMatter[settings[FIELD_NAME_KEY[field]]];
  if (isEmptyValue(existing)) return true;
  if (settings[FIELD_POLICY_KEY[field]] === "preserve") return false;
  const values = choiceValues(settings, field);
  return (
    values === undefined ||
    (typeof existing === "string" && values.includes(existing))
  );
}

export function shouldGenerate(
  frontMatter: Record<string, unknown>,
  settings: MetadataConfig,
): boolean {
  const fields = enabledFields(settings);
  return METADATA_FIELDS.some(
    (field) => fields.has(field) && willWrite(field, settings, frontMatter),
  );
}

// What a write pass actually did. `failures` is what separates "every field
// was already populated" from "every write threw" — before this, both surfaced
// as `hasChanges === false` and the file was reported as skipped (#187).
interface WriteOutcome {
  changed: boolean;
  failures: { field: string; error: unknown }[];
}

type NotWritten =
  | { kind: "skipped"; file: TFile; reason: SkipReason }
  | { kind: "error"; file: TFile; reason: string; error: unknown };

export type FileResult = { kind: "changed"; file: TFile } | NotWritten;

// The values a run would write, keyed by field ("title", "eyebrow"), not
// by the configured frontmatter name. A field left out would not be written:
// disabled, preserved and already populated, or blank in the model's answer.
export type Proposed = Partial<Record<MetadataField, string>>;

// A dry run makes the same billed call and writes nothing. Its own result type,
// so the command — which never previews — cannot be handed a preview.
// `unanswered` names the fields that must answer and did not (#322), so a
// preview reports what a real run would report beside what it would write.
export type PreviewResult =
  | {
      kind: "preview";
      file: TFile;
      proposed: Proposed;
      unanswered: MetadataField[];
    }
  | NotWritten;

// `| undefined`: callers forward an optional signal, and absent and undefined
// both mean "not cancellable".
export interface GenerateOptions {
  signal?: AbortSignal | undefined;
  dryRun?: boolean;
}

// The skips decided before anything is awaited — no I/O, no lock, no call —
// or undefined when the run should go ahead. Synchronous so the CLI can answer
// with them at once instead of starting a run that would only skip (#323).
// generateMetadataForFile calls it too, so the two cannot disagree.
export function skipBeforeCall(
  app: App,
  file: TFile,
  settings: MetadataConfig,
  signal?: AbortSignal,
): SkipReason | undefined {
  if (file.extension !== "md") return "not_markdown";
  if (!settings.anthropicApiKey) return "no_api_key";
  const frontMatter = app.metadataCache.getFileCache(file)?.frontmatter || {};
  if (!shouldGenerate(frontMatter, settings)) return "already_populated";
  if (signal?.aborted) return "cancelled";
  return undefined;
}

export function generateMetadataForFile(
  app: App,
  file: TFile,
  settings: MetadataConfig,
  opts: GenerateOptions & { dryRun: true },
): Promise<PreviewResult>;
export function generateMetadataForFile(
  app: App,
  file: TFile,
  settings: MetadataConfig,
  opts?: GenerateOptions & { dryRun?: false },
): Promise<FileResult>;
export async function generateMetadataForFile(
  app: App,
  file: TFile,
  settings: MetadataConfig,
  opts: GenerateOptions = {},
): Promise<FileResult | PreviewResult> {
  const skip = skipBeforeCall(app, file, settings, opts.signal);
  if (skip) return { kind: "skipped", file, reason: skip };
  const frontMatter = app.metadataCache.getFileCache(file)?.frontmatter || {};

  // Guards both entry points at the one place they share. Without it, a
  // double-triggered hotkey — or the command run on a file a CLI call is
  // already working on — makes two billed calls whose
  // writes both derive from equally stale pre-call snapshots.
  // Captured once: Obsidian mutates TFile.path in place on rename (which is
  // why its rename event has to hand you oldPath separately), so releasing
  // file.path after a multi-second call could release a different key than the
  // one acquired and leak the original for the rest of the session.
  const lockPath = file.path;
  if (!acquire(lockPath)) {
    return { kind: "skipped", file, reason: "locked" };
  }

  try {
    const { requestId, metadata } = await requestMetadata(
      app,
      file,
      settings,
      opts.signal,
    );
    if (opts.signal?.aborted) {
      return { kind: "skipped", file, reason: "nothing_written" };
    }
    const updates = planUpdates(metadata, settings, frontMatter);
    // Judged on the note as it is now, not the snapshot: a kind set by hand
    // during the call means there is nothing to report.
    const unanswered = unansweredChoices(
      metadata,
      settings,
      app.metadataCache.getFileCache(file)?.frontmatter || {},
    );
    if (opts.dryRun) {
      const proposed: Proposed = {};
      for (const u of updates) proposed[u.field] = u.value;
      return { kind: "preview", file, proposed, unanswered };
    }
    const unansweredNote =
      unanswered.length > 0
        ? new UnansweredChoiceError(unanswered).message
        : undefined;
    const outcome = await writeUpdates(
      app,
      file,
      updates,
      requestId,
      opts.signal,
    );
    if (outcome.failures.length > 0) {
      // A write that threw is not "nothing to do": the request was made and
      // billed, and the note did not get what the user asked for. Report it as
      // an error so the single-note flow shows a notice and the CLI reports
      // `error`; both treat "skipped" as unremarkable.
      const fields = outcome.failures.map((f) => f.field);
      const partial = outcome.changed ? " (other fields were written)" : "";
      return {
        kind: "error",
        file,
        // The write failure is the error the renderers act on, but an
        // unanswered field is still news, so it rides along in the prose.
        reason: `failed to write frontmatter: ${fields.join(", ")}${partial}${unansweredNote ? `; ${unansweredNote}` : ""}`,
        error: new FrontmatterWriteError(fields, outcome.failures[0]?.error),
      };
    }
    if (unanswered.length > 0) {
      // Not nothing_written: the call was billed for a field the note needed,
      // and the user should hear that it did not arrive.
      const error = new UnansweredChoiceError(unanswered);
      const partial = outcome.changed ? " (other fields were written)" : "";
      return {
        kind: "error",
        file,
        reason: `${error.message}${partial}`,
        error,
      };
    }
    return outcome.changed
      ? { kind: "changed", file }
      : { kind: "skipped", file, reason: "nothing_written" };
  } catch (error) {
    if (opts.signal?.aborted || isAbortError(error)) {
      return { kind: "skipped", file, reason: "cancelled" };
    }
    return {
      kind: "error",
      file,
      reason: error instanceof Error ? error.message : String(error),
      error,
    };
  } finally {
    release(lockPath);
  }
}

async function requestMetadata(
  app: App,
  file: TFile,
  settings: MetadataConfig,
  signal?: AbortSignal,
): Promise<{ requestId: string; metadata: MetadataFields }> {
  const requestId = newRequestId();

  const contentStr = await getContent(
    app,
    file,
    contentLimit(settings),
    settings.truncateMethod,
  );

  const { system, userMessage } = buildPrompt(
    contentStr,
    settings,
    `article-${requestId}`,
  );

  if (settings.debugLogging) {
    logDebug({
      event: "claude_request_start",
      file: file.path,
      model: settings.anthropicModel,
      requestId,
      promptLength: system.length,
      contentLength: userMessage.length,
    });
  }

  const startedAt = Date.now();
  let metadata: MetadataFields;
  let usage: TokenUsage | undefined;
  try {
    metadata = await callClaudeForMetadata(system, userMessage, settings, {
      signal,
      // Only when logging: the counts are for the console, nowhere else.
      ...(settings.debugLogging && {
        onUsage: (u: TokenUsage) => {
          usage = u;
        },
      }),
    });
  } catch (error) {
    if (settings.debugLogging) {
      logDebug({
        event: "claude_request_failed",
        file: file.path,
        model: settings.anthropicModel,
        requestId,
        durationMs: Date.now() - startedAt,
        errorKind: error instanceof ClaudeApiError ? error.kind : "unknown",
        errorMessage: error instanceof Error ? error.message : String(error),
        // Set when the response arrived and failed validation: billed anyway.
        inputTokens: usage?.inputTokens,
        outputTokens: usage?.outputTokens,
      });
    }
    throw error;
  }

  if (settings.debugLogging) {
    logDebug({
      event: "claude_request_completed",
      file: file.path,
      model: settings.anthropicModel,
      requestId,
      durationMs: Date.now() - startedAt,
      inputTokens: usage?.inputTokens,
      outputTokens: usage?.outputTokens,
    });
  }

  return { requestId, metadata };
}

// Each field carries its own policy, so the write method is decided per field
// rather than from one global flag (#252).
interface FieldUpdate {
  field: keyof Proposed;
  fieldName: string;
  value: string;
  policy: WritePolicy;
}

// What a run would write. Decided whole before any write, so a dry run can
// report it and a real run writes exactly this.
function planUpdates(
  metadata: MetadataFields,
  settings: MetadataConfig,
  frontMatter: Record<string, unknown>,
): FieldUpdate[] {
  const updates: FieldUpdate[] = [];
  // Every update is guarded on the same set that built the tool schema, so a
  // disabled field is never written and its existing value is left as it is —
  // not deleted (#305).
  const fields = enabledFields(settings);

  for (const field of METADATA_FIELDS) {
    if (!fields.has(field)) continue;
    const value = writableValue(field, metadata[field]);
    if (value === "") continue;
    updates.push({
      field,
      fieldName: settings[FIELD_NAME_KEY[field]],
      value,
      policy: settings[FIELD_POLICY_KEY[field]],
    });
  }

  // willWrite decides: a populated `preserve` field, or a choice field holding
  // a value off its list, is left alone — and left alone means not opening
  // the file at all. processFrontMatter serializes and writes back
  // on every call regardless of whether the callback mutated anything, so
  // calling it here cost an mtime bump, a vault modify event and disk I/O per
  // skipped field, per file (#185).
  return updates.filter((u) => willWrite(u.field, settings, frontMatter));
}

// The fields that must name a value, would have been written, and did not get
// one. A preserved field that is already populated would not be written
// whatever came back, so its answer does not matter and is not reported.
function unansweredChoices(
  metadata: MetadataFields,
  settings: MetadataConfig,
  frontMatter: Record<string, unknown>,
): MetadataField[] {
  const fields = enabledFields(settings);
  return METADATA_FIELDS.filter(
    (field) =>
      fields.has(field) &&
      requiresChoice(field) &&
      metadata[field] === undefined &&
      willWrite(field, settings, frontMatter),
  );
}

// The value that would actually be written, or "" for nothing. Judged on that,
// not the raw string: validateMetadataInput only checks that free-text fields
// are strings, so "   " reached the write as truthy and wrote a blank
// description. stripSurroundingQuotes trims and can empty a title outright —
// `""` unwraps to "" — which once wrote an empty title while reporting
// success. A choice field arrives already checked against its list, or absent.
function writableValue(field: MetadataField, raw: string | undefined): string {
  if (raw === undefined) return "";
  if (field === "title") return stripSurroundingQuotes(raw);
  return raw.trim() === "" ? "" : raw;
}

async function writeUpdates(
  app: App,
  file: TFile,
  updates: FieldUpdate[],
  requestId: string,
  signal?: AbortSignal,
): Promise<WriteOutcome> {
  const failures: WriteOutcome["failures"] = [];
  let hasChanges = false;

  // `preserve` re-checks emptiness against the live frontmatter inside
  // processFrontMatter rather than the `frontMatter` snapshot, which was taken
  // before a request that can run for REQUEST_TIMEOUT_MS — otherwise a value
  // the user typed during the call gets overwritten (#178). `regenerate` is
  // asked for explicitly.
  async function writeField(u: FieldUpdate): Promise<boolean> {
    try {
      return await updateFrontMatter(
        app,
        file,
        u.fieldName,
        u.value,
        u.policy === "preserve" ? "update_if_empty" : "update",
      );
    } catch (error) {
      logError({
        event: "frontmatter_write_failed",
        file: file.path,
        requestId,
        field: u.fieldName,
        errorMessage: error instanceof Error ? error.message : String(error),
        errorName: error instanceof Error ? error.name : undefined,
        errorStack: error instanceof Error ? error.stack : undefined,
      });
      failures.push({ field: u.fieldName, error });
      return false;
    }
  }

  for (const u of updates) {
    if (signal?.aborted) {
      return { changed: hasChanges, failures };
    }
    if (await writeField(u)) {
      hasChanges = true;
    }
  }

  return { changed: hasChanges, failures };
}
