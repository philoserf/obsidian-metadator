// Abort signalling is not uniform across runtimes: fetch in Obsidian's Electron
// renderer rejects with a DOMException named "AbortError", while the SDK and
// some polyfills throw a plain Error with the same name. Both request paths
// (metadata.ts and the Claude adapter) need the same answer, so there is one
// definition rather than two that can drift apart.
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

// A frontmatter write that threw, carrying which fields failed. Modelled the
// way the SDK's failures already are — a class the renderers can `instanceof`
// — because the alternative is matching on the prose in FileResult.reason,
// which is the exact thing SkipReason exists to stop (#234). "Not a
// ClaudeApiError, therefore a write failure" is not safe either: a cachedRead
// that throws inside getContent lands in the same catch and would be
// mislabelled the other way.
export class FrontmatterWriteError extends Error {
  readonly fields: string[];
  override readonly cause: unknown;

  constructor(fields: string[], cause: unknown) {
    super(`failed to write frontmatter: ${fields.join(", ")}`);
    this.name = "FrontmatterWriteError";
    this.fields = fields;
    this.cause = cause;
  }
}

// A choice field that must name a value (kind, #322) and came back with none
// or one off its list. The other fields from that billed call are written;
// this carries which fields went unanswered, for the same reason
// FrontmatterWriteError carries its fields: renderers branch on the type,
// never on the prose in FileResult.reason.
export class UnansweredChoiceError extends Error {
  readonly fields: string[];

  constructor(fields: string[]) {
    super(`no listed value for ${fields.join(", ")} in the model's answer`);
    this.name = "UnansweredChoiceError";
    this.fields = fields;
  }
}

// A run cancelled after at least one write landed, carrying the fields it
// never reached. Without it the run reported plain success and the user never
// heard which fields were skipped (#395). Before any write, a cancel is the
// `cancelled_after_call` skip instead: the note is as it was.
export class WriteCancelledError extends Error {
  readonly fields: string[];

  constructor(fields: string[]) {
    super(`cancelled before writing ${fields.join(", ")}`);
    this.name = "WriteCancelledError";
    this.fields = fields;
  }
}
