import {
  type App,
  type CliData,
  getFrontMatterInfo,
  parseYaml,
  type TFile,
} from "obsidian";
import { errorMessage } from "./errors";
import { newRequestId } from "./logger";
import {
  cachedFrontMatter,
  type FileResult,
  generateMetadataForFile,
  skipBeforeCall,
} from "./metadata";
import {
  anyFieldEnabled,
  FIELDS,
  type FieldValues,
  METADATA_FIELDS,
  type MetadataConfig,
  type MetadataField,
  NO_FIELDS_ENABLED_MESSAGE,
} from "./settings";

// What `obsidian metadator:generate` prints: one JSON object, so a skill can
// parse the outcome instead of scraping a sentence. `reason` on a skip is the
// closed SkipReason union and safe to match; on an error it is prose, for
// display only. A `preview` (from `dry-run`) carries only the fields the run
// would write, with the values it would write, `unchanged` for fields the
// note already holds, the answer itself or a preserve value typed during the
// call (#372, #390), `missing` for fields the model left blank (#390), and
// `unanswered` when a field that must answer did not (#322); nothing was written. An error from a run
// that reached the note also carries what the note now holds, because some
// fields may have been written before or beside the failure.
export type CliOutput =
  | ({
      status: "changed" | "skipped";
      file: string;
      reason?: string;
    } & FieldValues<unknown>)
  | ({
      status: "preview";
      file: string;
      unchanged?: MetadataField[];
      missing?: MetadataField[];
      unanswered?: MetadataField[];
    } & FieldValues)
  | ({ status: "error"; file?: string; reason: string } & FieldValues<unknown>);

// The Obsidian CLI stops waiting for a handler after roughly 10-20 ms and
// prints nothing, while the handler finishes in the background (#323). A
// generation takes seconds, so `metadator:generate` answers at once: with its
// final JSON when it can tell without a network call, otherwise with
// `{status: "started", id}`. `metadator:result id=` then prints what
// runCliGenerate returned. Runs live in memory only, so nothing syncs.
export type StartOutput =
  | CliOutput
  | { status: "started"; id: string; file: string };
export type ResultOutput =
  | (CliOutput & { id: string })
  | { status: "running"; id: string }
  | { status: "error"; reason: string };

// Enough for a batch of CLI calls to be read back, small enough that a session
// of them cannot grow without bound. The oldest is dropped first.
export const MAX_CLI_RUNS = 50;

export class CliRuns {
  private readonly runs = new Map<string, CliOutput | "running">();

  // Every id this session has issued, evicted ones too. A string per CLI run,
  // gone when the plugin unloads.
  private readonly issued = new Set<string>();

  // The id generator is the logger's, whose tolerance for collisions is a
  // log-reading argument (the file path tells two records apart). Here the id
  // is the only key, so a repeat is drawn again rather than tolerated (#376).
  constructor(private readonly draw: () => string = newRequestId) {}

  // Records a run and returns its id. The id is minted here, so no caller can
  // hand in one that is taken, and never reissued, so a client still polling
  // an evicted run hears "no run" rather than another note's result.
  start(work: Promise<CliOutput>): string {
    let id = this.draw();
    while (this.issued.has(id)) id = this.draw();
    this.issued.add(id);
    this.runs.set(id, "running");
    while (this.runs.size > MAX_CLI_RUNS) {
      const oldest = this.runs.keys().next().value;
      if (oldest === undefined) break;
      this.runs.delete(oldest);
    }
    // runCliGenerate() never rejects. An evicted run stays evicted.
    void work.then((output) => {
      if (this.runs.has(id)) this.runs.set(id, output);
    });
    return id;
  }

  read(id: string): CliOutput | "running" | undefined {
    return this.runs.get(id);
  }
}

export function startGenerate(
  app: App,
  settings: MetadataConfig,
  params: CliData,
  runs: CliRuns,
  signal?: AbortSignal,
): string {
  const target = resolveTarget(app, settings, params);
  if (!target.ok) return JSON.stringify(target.out);
  const { file } = target;
  const skip = skipBeforeCall(app, file, settings, signal);
  if (skip) {
    // Nothing was written, so the cache is as current as the disk, and
    // reading it keeps this answer synchronous. A dry run's skip carries no
    // fields, as runCliGenerate's does not.
    const out: CliOutput = {
      status: "skipped",
      file: file.path,
      reason: skip,
      ...(params["dry-run"] === "true"
        ? {}
        : cachedFields(app, file, settings)),
    };
    return JSON.stringify(out);
  }
  const id = runs.start(runCliGenerate(app, settings, params, signal));
  const started: StartOutput = { status: "started", id, file: file.path };
  return JSON.stringify(started);
}

export function readResult(params: CliData, runs: CliRuns): string {
  const id = params.id;
  let out: ResultOutput;
  if (!id || id === "true") {
    out = { status: "error", reason: "id=<run id> is required" };
  } else {
    const state = runs.read(id);
    out =
      state === undefined
        ? { status: "error", reason: `no run ${id}` }
        : state === "running"
          ? { status: "running", id }
          : { ...state, id };
  }
  return JSON.stringify(out);
}

// The checks that need no file contents: fields switched on, a path given, a
// file at it. Returns the file, or the error to print.
function resolveTarget(
  app: App,
  settings: MetadataConfig,
  params: CliData,
): { ok: true; file: TFile } | { ok: false; out: CliOutput } {
  // An error, not a skip: nothing about the file was consulted, and a skill
  // driving the CLI should stop rather than move on to the next path (#305).
  if (!anyFieldEnabled(settings)) {
    return {
      ok: false,
      out: { status: "error", reason: NO_FIELDS_ENABLED_MESSAGE },
    };
  }
  const path = params.path;
  if (!path || path === "true") {
    return {
      ok: false,
      out: { status: "error", reason: "path=<vault path> is required" },
    };
  }
  const file = app.vault.getFileByPath(path);
  if (!file) {
    return {
      ok: false,
      out: { status: "error", file: path, reason: "no such file" },
    };
  }
  return { ok: true, file };
}

// One CLI run to its outcome. The CLI is the second entry point beside the
// command, and like it renders a FileResult rather than deciding anything:
// the key check, the lock and the write policies are all
// generateMetadataForFile's. It never rejects — a rejection would leave the
// run "running" forever in CliRuns.
export async function runCliGenerate(
  app: App,
  settings: MetadataConfig,
  params: CliData,
  signal?: AbortSignal,
): Promise<CliOutput> {
  const target = resolveTarget(app, settings, params);
  if (!target.ok) return target.out;
  const { file } = target;
  const path = file.path;

  try {
    // A boolean flag arrives as "true" when given.
    if (params["dry-run"] === "true") {
      const preview = await generateMetadataForFile(app, file, settings, {
        signal,
        dryRun: true,
      });
      if (preview.kind === "error") {
        return { status: "error", file: path, reason: preview.reason };
      }
      if (preview.kind === "skipped") {
        return { status: "skipped", file: path, reason: preview.reason };
      }
      return {
        status: "preview",
        file: path,
        ...preview.proposed,
        ...(preview.unchanged.length > 0 && { unchanged: preview.unchanged }),
        ...(preview.missing.length > 0 && { missing: preview.missing }),
        ...(preview.unanswered.length > 0 && {
          unanswered: preview.unanswered,
        }),
      };
    }
    const result = await generateMetadataForFile(app, file, settings, {
      signal,
    });
    if (result.kind === "error") {
      // The read-back shows what a partial write left; it must never cost the
      // run's own reason. A note moved or deleted during the call cannot be
      // read, and the outer catch would report that instead (#337).
      const fields = await readFields(app, file, settings).catch(() => ({}));
      return {
        status: "error",
        file: path,
        reason: result.reason,
        ...fields,
      };
    }
    return {
      status: result.kind,
      file: path,
      ...skipReason(result),
      ...(await readFields(app, file, settings)),
    };
  } catch (error) {
    return {
      status: "error",
      file: path,
      reason: errorMessage(error),
    };
  }
}

function skipReason(result: FileResult): { reason?: string } {
  return result.kind === "skipped" ? { reason: result.reason } : {};
}

function fieldsFrom(
  fm: Record<string, unknown>,
  settings: MetadataConfig,
): FieldValues<unknown> {
  return Object.fromEntries(
    METADATA_FIELDS.map((field) => [
      field,
      fm[settings[FIELDS[field].nameKey]],
    ]),
  );
}

function cachedFields(
  app: App,
  file: TFile,
  settings: MetadataConfig,
): FieldValues<unknown> {
  if (file.extension !== "md") return {};
  return fieldsFrom(cachedFrontMatter(app, file), settings);
}

// Read back from disk, not from what the pipeline sent: under `preserve` the
// note holds something other than the model's answer, and the
// metadata cache lags a write that has just landed. Reading the file is the
// one source that cannot disagree with the note.
async function readFields(
  app: App,
  file: TFile,
  settings: MetadataConfig,
): Promise<FieldValues<unknown>> {
  if (file.extension !== "md") return {};
  const info = getFrontMatterInfo(await app.vault.read(file));
  const fm: Record<string, unknown> = info.exists
    ? (parseYaml(info.frontmatter) ?? {})
    : {};
  return fieldsFrom(fm, settings);
}
