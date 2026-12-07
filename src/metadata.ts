import type { App, TFile } from "obsidian";
import {
  ClaudeApiError,
  callClaudeForMetadata,
  type TokenUsage,
} from "./adapters/claude";
import { updateFrontMatter } from "./adapters/frontmatter";
import { contentLimit, getContent } from "./content/getContent";
import { isEmptyValue } from "./emptyValue";
import { errorMessage, IncompleteRunError, isAbortError } from "./errors";
import { acquire, release } from "./inFlight";
import { errorFields, logDebug, logError, newRequestId } from "./logger";
import { buildPrompt } from "./prompt";
import {
  choiceOf,
  choiceValues,
  enabledFields,
  FIELDS,
  type FieldValues,
  METADATA_FIELDS,
  type MetadataConfig,
  type MetadataField,
  requiresChoice,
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

// Why a file was passed over. A closed union, not prose: these mean
// materially different things to a user, and five are load-bearing —
// "nothing_written", "unchanged" and "cancelled_after_call" are the skips that
// follow a *billed* API call (an answer a field came back blank in; one with
// nothing that needed writing, #372; and a run stopped before its writes,
// #390), "cancelled_during_call" one that may have been billed (a cancel after
// the request was started, before its answer, #401), and "locked" is the only one
// that means "try again in a minute"; plain "cancelled" is a cancel before
// the request was started. Recovering those distinctions from a sentence
// meant an exported string constant compared with === , which
// is a missing case in the union wearing a disguise, and it only ever scaled
// to the one case someone needed (#234).
//
// The rule this encodes: prose may be displayed, never matched.
export type SkipReason =
  | "not_markdown"
  | "no_api_key"
  | "already_populated"
  | "cancelled"
  | "cancelled_during_call"
  | "cancelled_after_call"
  | "locked"
  | "nothing_written"
  | "unchanged";

// Whether a field would be written, given the note's frontmatter. An empty
// field is written. A populated one is kept under `preserve` and replaced
// under `regenerate` — unless it is a choice field holding a value off its
// list, which is kept under either policy (#334). Such a value was set by
// something the list leaves out on purpose, like kind's journal, index and
// archive, which templates and archiving set (#322); the model can only answer
// from the list, so regenerate would otherwise turn every journal into a log.
//
// The one answer, asked by shouldGenerate before the call, by planUpdates
// after it (which also decides the unanswered fields, #394), and by writeField inside
// processFrontMatter, against the note as it is at write time (#393). If they disagreed, a call
// would be billed and nothing written from it, or a field reported unanswered
// that would never have been written. planUpdates also passes over a value the
// note already holds, which only the answer can show, and asks again on the
// note after the call, which keeps a preserve field the user filled during it;
// both are reported as "unchanged", not as a disagreement (#372, #390). Each caller asks only about enabled
// fields, so a disabled one is never written. A note where no enabled field
// would be written is not worth a call, and with every field off no note is,
// so no entry point reaches the API (#305).
function willWrite(
  field: MetadataField,
  settings: MetadataConfig,
  frontMatter: Record<string, unknown>,
): boolean {
  const existing = frontMatter[settings[FIELDS[field].nameKey]];
  if (isEmptyValue(existing)) return true;
  if (settings[FIELDS[field].policyKey] === "preserve") return false;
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
  // The fields an abort kept the loop from attempting. An abort after the last
  // write leaves this empty: every field had its outcome.
  unreached: string[];
  failures: { field: string; error: unknown }[];
}

type NotWritten =
  | { kind: "skipped"; file: TFile; reason: SkipReason }
  | { kind: "error"; file: TFile; reason: string; error: unknown };

export type FileResult = { kind: "changed"; file: TFile } | NotWritten;

// A dry run makes the same billed call and writes nothing. Its own result type,
// so the command — which never previews — cannot be handed a preview.
// `proposed` holds the values a run would write; a field left out would not be
// written: disabled, preserved and already populated, blank in the model's
// answer, or already holding that value or (under preserve) a value typed
// during the call. `unchanged` names the kept fields (#372, #390), `missing`
// the blank answers that make a real run `nothing_written` (#390), and
// `unanswered` the fields that must answer and did not (#322), so a preview
// reports what a real run would report beside what it would write. It reads
// the metadata cache; a value typed too recently to reach it is seen only by
// a real run's write-time check (#393).
export type PreviewResult =
  | {
      kind: "preview";
      file: TFile;
      proposed: FieldValues;
      unchanged: MetadataField[];
      missing: MetadataField[];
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
  if (!shouldGenerate(cachedFrontMatter(app, file), settings)) {
    return "already_populated";
  }
  if (signal?.aborted) return "cancelled";
  return undefined;
}

// A note's frontmatter as the metadata cache holds it, or an empty record.
export function cachedFrontMatter(
  app: App,
  file: TFile,
): Record<string, unknown> {
  return app.metadataCache.getFileCache(file)?.frontmatter ?? {};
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
  const frontMatter = cachedFrontMatter(app, file);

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

  // How far the call got, which decides what a cancel means (#401): before
  // the request is handed to the SDK, free; once started, it may have been
  // billed; once the answer is in, it was, and a failure past that point is
  // reported as itself.
  // Widened on purpose: the callback below moves it, which narrowing can't see.
  let stage = "before" as "before" | "started" | "answered";
  try {
    const { requestId, metadata } = await requestMetadata(
      app,
      file,
      settings,
      opts.signal,
      () => {
        stage = "started";
      },
    );
    stage = "answered";
    if (opts.signal?.aborted) {
      return { kind: "skipped", file, reason: "cancelled_after_call" };
    }
    // The note as it is now, not the snapshot. A kind filled under preserve,
    // or set off the list, during the call means there is nothing to report;
    // a listed kind under regenerate would still be replaced, so an omitted
    // answer is still reported. A field edited during the
    // call no longer holds the answer, so it is not unchanged; a preserve field
    // filled during the call is kept, so it is (#390).
    const live = cachedFrontMatter(app, file);
    const { updates, unchanged, missing, unanswered } = planUpdates(
      metadata,
      settings,
      frontMatter,
      live,
    );
    if (opts.dryRun) {
      const proposed: FieldValues = {};
      for (const u of updates) proposed[u.field] = u.value;
      return {
        kind: "preview",
        file,
        proposed,
        unchanged,
        missing,
        unanswered,
      };
    }
    const outcome = await writeUpdates(
      app,
      file,
      settings,
      updates,
      requestId,
      opts.signal,
    );
    // Stopped before any write landed, with nothing else to report: the note
    // is as it was, and only the billed call is news. An unanswered field is
    // never in `updates`, so a cancel cannot be why it went unwritten; it is
    // reported beside the cancel, below (#395).
    if (
      !outcome.changed &&
      outcome.unreached.length > 0 &&
      outcome.failures.length === 0 &&
      unanswered.length === 0
    ) {
      return { kind: "skipped", file, reason: "cancelled_after_call" };
    }
    // Anything else short of every field is an error, not "nothing to do":
    // the request was billed and the note did not get all the user asked for,
    // so the single-note flow shows a notice and the CLI reports `error`.
    // Every reason goes in one carrier, so none hides another (#395).
    if (
      outcome.failures.length > 0 ||
      outcome.unreached.length > 0 ||
      unanswered.length > 0
    ) {
      const error = new IncompleteRunError({
        failed: outcome.failures.map((f) => f.field),
        ...(outcome.failures[0] && { failure: outcome.failures[0].error }),
        unreached: outcome.unreached,
        unanswered: unanswered.map((f) => settings[FIELDS[f].nameKey]),
        written: outcome.changed,
      });
      return { kind: "error", file, reason: error.message, error };
    }
    if (outcome.changed) return { kind: "changed", file };
    // Every field was reached and none written. Each ended kept (passed over
    // in the plan, or refused at write time because the user's value reached
    // the file before the metadata cache), a valid "none", or blank; one blank
    // field makes the answer "nothing usable", whatever the others did (#390).
    const reason = missing.length > 0 ? "nothing_written" : "unchanged";
    return { kind: "skipped", file, reason };
  } catch (error) {
    // The adapter hands every abort back as an AbortError, the SDK's own
    // included, and marks whatever the server replied — a status error, or an
    // answer that failed to read — as `responded`. A reply, or any failure
    // once the answer is in, is reported as itself even when a cancel landed
    // beside it; only an abort or a transport failure under a cancel is the
    // cancel (#401).
    // Before the request starts, only an abort is a cancel: a note that fails
    // to read is reported as itself even under one.
    const replied =
      stage === "answered" ||
      (error instanceof ClaudeApiError && error.responded);
    const cancelled =
      isAbortError(error) || (stage === "started" && opts.signal?.aborted);
    if (!replied && cancelled) {
      const reason =
        stage === "started" ? "cancelled_during_call" : "cancelled";
      return { kind: "skipped", file, reason };
    }
    return {
      kind: "error",
      file,
      reason: errorMessage(error),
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
  signal: AbortSignal | undefined,
  onStart: () => void,
): Promise<{ requestId: string; metadata: FieldValues }> {
  const requestId = newRequestId();
  // Decided once: the records and the token counts they report go together.
  const logging = settings.debugLogging;
  const debug = logging ? logDebug : () => {};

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

  debug({
    event: "claude_request_start",
    file: file.path,
    model: settings.anthropicModel,
    requestId,
    promptLength: system.length,
    contentLength: userMessage.length,
  });

  const startedAt = Date.now();
  let metadata: FieldValues;
  let usage: TokenUsage | undefined;
  try {
    metadata = await callClaudeForMetadata(system, userMessage, settings, {
      signal,
      // Once started, the SDK may still be building the request or waiting to
      // retry; a cancel's notice claims only that it may have been billed.
      onStart,
      // Only when logging: the counts are for the console, nowhere else.
      ...(logging && {
        onUsage: (u: TokenUsage) => {
          usage = u;
        },
      }),
    });
  } catch (error) {
    debug({
      event: "claude_request_failed",
      file: file.path,
      model: settings.anthropicModel,
      requestId,
      durationMs: Date.now() - startedAt,
      errorKind:
        error instanceof ClaudeApiError
          ? error.kind
          : isAbortError(error)
            ? "aborted"
            : "unknown",
      errorMessage: errorMessage(error),
      // Set when the response arrived and failed validation: billed anyway.
      inputTokens: usage?.inputTokens,
      outputTokens: usage?.outputTokens,
    });
    throw error;
  }

  debug({
    event: "claude_request_completed",
    file: file.path,
    model: settings.anthropicModel,
    requestId,
    durationMs: Date.now() - startedAt,
    inputTokens: usage?.inputTokens,
    outputTokens: usage?.outputTokens,
  });

  return { requestId, metadata };
}

// The write re-asks willWrite of the field, under its own policy (#252), at
// write time (#393).
interface FieldUpdate {
  field: MetadataField;
  fieldName: string;
  value: string;
}

// Each field the run was asked to write, sorted into at most one of: what to
// write; `unchanged`, the note already holds it; `missing`, the model gave no
// usable answer for it; `unanswered`, a field that must name a value did not.
// A choice field that may answer none and did is in none of them. Decided whole before any write, so a dry run can
// report it and a real run writes exactly this.
//
// Two notes go into it. The snapshot from before the call says which fields
// the run was asked to write: a populated `preserve` field, or a choice field
// holding a value off its list, was never in play, and leaving it alone means
// not opening the file at all, since processFrontMatter writes back on every
// call whether or not the callback changed anything (#185). The live note,
// after the call, says what is still worth writing: not a value it already
// holds (#372), and not a field the user filled while the call ran, which
// willWrite on it now keeps — under either policy for an off-list choice value
// (#390). Both are `unchanged`, the note's values kept, whether or not the
// model answered the field. A field in play with no answer is `missing`, or
// `unanswered` when it must name a value (#322); deciding that here, past the
// same two gates, means a field the run was never going to write cannot be
// reported unanswered (#394).
interface Plan {
  updates: FieldUpdate[];
  unchanged: MetadataField[];
  missing: MetadataField[];
  unanswered: MetadataField[];
}

function planUpdates(
  metadata: FieldValues,
  settings: MetadataConfig,
  frontMatter: Record<string, unknown>,
  live: Record<string, unknown>,
): Plan {
  const plan: Plan = {
    updates: [],
    unchanged: [],
    missing: [],
    unanswered: [],
  };
  // Every field is guarded on the same set that built the tool schema, so a
  // disabled field is never written and its existing value is left as it is —
  // not deleted (#305).
  const fields = enabledFields(settings);

  for (const field of METADATA_FIELDS) {
    if (!fields.has(field) || !willWrite(field, settings, frontMatter)) {
      continue;
    }
    const fieldName = settings[FIELDS[field].nameKey];
    const value = writableValue(field, metadata[field]);
    if (
      !willWrite(field, settings, live) ||
      (value !== "" && live[fieldName] === value)
    ) {
      plan.unchanged.push(field);
    } else if (value === "") {
      // A choice field that may answer none has answered; one that must has
      // not (#322).
      if (requiresChoice(field)) plan.unanswered.push(field);
      else if (!choiceOf(field)) plan.missing.push(field);
    } else {
      plan.updates.push({
        field,
        fieldName,
        value,
      });
    }
  }
  return plan;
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
  settings: MetadataConfig,
  updates: FieldUpdate[],
  requestId: string,
  signal?: AbortSignal,
): Promise<WriteOutcome> {
  const failures: WriteOutcome["failures"] = [];
  let hasChanges = false;

  // willWrite asks again of the frontmatter as it is at write time, because
  // the plan came from the metadata cache, which lags the editor: a preserve
  // field or an off-list choice value typed during the call is kept, under
  // either policy (#178, #393). A refused write still goes through
  // processFrontMatter, which saves the file on every call (#185); planUpdates
  // has already passed over every field the cache shows it would refuse, so
  // this costs a save only in the cache-lag window.
  async function writeField(u: FieldUpdate): Promise<boolean> {
    try {
      return await updateFrontMatter(app, file, u.fieldName, u.value, (live) =>
        willWrite(u.field, settings, live),
      );
    } catch (error) {
      logError({
        event: "frontmatter_write_failed",
        file: file.path,
        requestId,
        field: u.fieldName,
        ...errorFields(error),
      });
      failures.push({ field: u.fieldName, error });
      return false;
    }
  }

  for (const [i, u] of updates.entries()) {
    if (signal?.aborted) {
      const unreached = updates.slice(i).map((v) => v.fieldName);
      return { changed: hasChanges, unreached, failures };
    }
    if (await writeField(u)) hasChanges = true;
  }

  return { changed: hasChanges, unreached: [], failures };
}
