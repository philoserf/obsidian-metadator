import { type App, Notice } from "obsidian";
import { ClaudeApiError } from "./adapters/claude";
import { errorMessage, IncompleteRunError } from "./errors";
import { errorFields, logError } from "./logger";
import { generateMetadataForFile, type SkipReason } from "./metadata";
import {
  anyFieldEnabled,
  type MetadataConfig,
  NO_FIELDS_ENABLED_MESSAGE,
} from "./settings";

// The single-note presentation layer. Every
// user-facing sentence for this entry point lives here; metadata.ts returns
// data and renders nothing (#239). Before the split it did both, and the two
// collided — one failed frontmatter write produced four notices, the last of
// which called it an "Unexpected error", the wording reserved for an unknown
// API failure, sending the user to check an API key that was fine.

export interface InteractiveGenerateOptions {
  signal?: AbortSignal;
}

const were = (fields: string[]) => (fields.length > 1 ? "were" : "was");
// Ends a message with one stop, whether or not it brought its own.
const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

// One sentence per reason the run fell short, so a cancel, a failed write and
// an unanswered field reported together are all heard (#395).
function shortfallNotice(e: IncompleteRunError): string {
  const sentences: string[] = [];
  if (e.failed.length > 0) {
    sentences.push(
      `Could not write ${e.failed.join(", ")} to this note's frontmatter: ${sentence(errorMessage(e.failure))}`,
    );
  }
  if (e.unreached.length > 0) {
    sentences.push(
      `Cancelled before ${e.unreached.join(", ")} ${were(e.unreached)} written.`,
    );
  }
  if (e.unanswered.length > 0) {
    const fields = e.unanswered.join(", ");
    sentences.push(
      `The model named no ${fields} from your list, so ${fields} ${were(e.unanswered)} not written. Run it again or set it by hand.`,
    );
  }
  if (e.written) sentences.push("Other fields were written.");
  // Every shortfall follows a billed call.
  sentences.push("The request was still billed.");
  return sentences.join(" ");
}

function notifyError(error: unknown): void {
  // Checked before the ClaudeApiError branches: a write failure never reached
  // the API, and without this it fell through to the generic bottom case and
  // was reported as "Unexpected error" (#239).
  if (error instanceof IncompleteRunError) {
    new Notice(shortfallNotice(error), 8000);
    return;
  }
  if (error instanceof ClaudeApiError) {
    switch (error.kind) {
      case "auth":
        new Notice(
          "Authentication failed. Please check your API key in Settings → Metadator",
          8000,
        );
        return;
      case "rate_limit":
        new Notice(
          "Rate limit exceeded. Please wait a moment and try again.",
          8000,
        );
        return;
      case "overloaded":
        new Notice(
          "API is currently overloaded. Please try again in a moment.",
          8000,
        );
        return;
      case "connection":
        new Notice(
          "Could not reach the API. Check your network connection and try again.",
          8000,
        );
        return;
      case "api":
        new Notice(`API error: ${error.message}`, 8000);
        return;
      case "unknown":
        new Notice(`Unexpected error: ${error.message}`, 8000);
        return;
    }
  }
  new Notice(`Unexpected error: ${errorMessage(error)}`, 8000);
}

// Every skip gets a sentence. The command used to fall off the end of an
// else-if chain for four of the six, so running it on a fully-populated note
// produced no notice, no log and no modal — indistinguishable from a broken
// hotkey (#237).
function skipNotice(reason: SkipReason): string {
  switch (reason) {
    case "not_markdown":
      return "Current file is not a markdown file";
    case "no_api_key":
      return "Please configure your Anthropic API key in Settings → Metadator";
    case "already_populated":
      return "Every field is already populated — nothing to generate";
    case "cancelled":
      return "Generation cancelled";
    case "cancelled_during_call":
      return "Generation cancelled after the request was started, so it may have been billed.";
    case "cancelled_after_call":
      return "Generation cancelled before anything was written. The request was still billed.";
    case "locked":
      return "Already generating metadata for this note";
    case "nothing_written":
      // This, "unchanged" and "cancelled_after_call" are the skips that follow
      // a billed call, so each says so rather than sharing the quiet "nothing
      // to do" wording.
      return "The model returned nothing usable, so nothing was written. The request was still billed.";
    case "unchanged":
      return "Nothing needed writing, so the note is unchanged. The request was still billed.";
  }
}

export async function runCommand(
  app: App,
  settings: MetadataConfig,
  opts: InteractiveGenerateOptions = {},
): Promise<void> {
  // A configuration problem, not a property of the note, so it is reported
  // before anything else. shouldGenerate would also refuse, but as
  // "already populated", which sends the user looking at the note (#305).
  if (!anyFieldEnabled(settings)) {
    new Notice(NO_FIELDS_ENABLED_MESSAGE, 8000);
    return;
  }

  const file = app.workspace.getActiveFile();
  if (!file) {
    new Notice("Please open a file first");
    return;
  }

  // The "not markdown" and "no API key" guards are gone from here: they were
  // duplicated with generateMetadataForFile five lines later, purely so this
  // path could word them itself. With typed reasons the wrapper renders them
  // from the result instead. Only the no-file guard stays, because there is no
  // file to pass.
  const notice = new Notice("Generating metadata...", 0);
  let result: Awaited<ReturnType<typeof generateMetadataForFile>>;
  try {
    result = await generateMetadataForFile(app, file, settings, {
      signal: opts.signal,
    });
  } finally {
    notice.hide();
  }

  if (result.kind === "changed") {
    new Notice("Metadata updated successfully");
    return;
  }

  if (result.kind === "skipped") {
    new Notice(skipNotice(result.reason));
    return;
  }

  notifyError(result.error);
  logError({
    event: "generation_failed",
    file: file.path,
    errorKind:
      result.error instanceof ClaudeApiError
        ? result.error.kind
        : result.error instanceof IncompleteRunError
          ? "incomplete"
          : "unknown",
    ...errorFields(result.error),
  });
}
