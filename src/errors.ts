// Abort signalling is not uniform across runtimes: fetch in Obsidian's Electron
// renderer rejects with a DOMException named "AbortError", and some polyfills
// throw a plain Error with the same name. The SDK's own APIUserAbortError is
// neither, so callers that must see a cancel check signal.aborted too. Both
// request paths (metadata.ts and the Claude adapter) need the same answer, so
// there is one definition rather than two that can drift apart.
export function isAbortError(error: unknown): boolean {
  return (
    (error instanceof Error && error.name === "AbortError") ||
    (typeof DOMException !== "undefined" &&
      error instanceof DOMException &&
      error.name === "AbortError")
  );
}

// The message of anything thrown: an Error's own, or the value as a string.
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// A billed run that did not write every field it was asked to, carrying why,
// field by field, in the note's own key names. One carrier, because the three
// reasons are independent and arrive together: a write can throw, a cancel
// can then leave later fields unreached, and a choice field can come back
// unanswered beside both. One class per reason made the result pick one, and
// the notice dropped the rest (#395).
//
// Typed for the same reason the SDK's failures are — renderers branch on the
// class and read the lists, never the prose in FileResult.reason (#234). "Not
// a ClaudeApiError, therefore a write failure" is not safe: a cachedRead that
// throws inside getContent lands in the same catch.
export interface Shortfall {
  // Writes that threw, and the first one's error.
  failed: string[];
  failure?: unknown;
  // Fields a cancel kept from being attempted.
  unreached: string[];
  // Fields that must name a listed value (kind, #322) and did not.
  unanswered: string[];
  // Whether any other field was written.
  written: boolean;
}

export class IncompleteRunError extends Error implements Shortfall {
  readonly failed: string[];
  readonly failure?: unknown;
  readonly unreached: string[];
  readonly unanswered: string[];
  readonly written: boolean;

  constructor(s: Shortfall) {
    const parts = [
      s.failed.length > 0 &&
        `failed to write frontmatter: ${s.failed.join(", ")}`,
      s.unreached.length > 0 &&
        `cancelled before writing ${s.unreached.join(", ")}`,
      s.unanswered.length > 0 &&
        `no listed value for ${s.unanswered.join(", ")} in the model's answer`,
    ].filter((p): p is string => typeof p === "string");
    super(
      `${parts.join("; ")}${s.written ? " (other fields were written)" : ""}`,
    );
    this.name = "IncompleteRunError";
    this.failed = s.failed;
    if ("failure" in s) this.failure = s.failure;
    this.unreached = s.unreached;
    this.unanswered = s.unanswered;
    this.written = s.written;
  }
}
