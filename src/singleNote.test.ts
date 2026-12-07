import { beforeEach, describe, expect, mock, test } from "bun:test";
import type { App } from "obsidian";
import {
  DEFAULT_SETTINGS,
  type MetadataConfig,
  NO_FIELDS_ENABLED_MESSAGE,
} from "./settings";
import { FakeNotice } from "./testDoubles";

const mockCreate = mock();
mock.module("@anthropic-ai/sdk", () => {
  class APIError extends Error {}
  class Anthropic {
    messages = { create: mockCreate };
    static AuthenticationError = class extends Error {};
    static RateLimitError = class extends Error {};
    static InternalServerError = class extends Error {};
    static APIError = APIError;
    static APIConnectionError = class extends APIError {};
    // What the SDK throws on an aborted signal (#401).
    static APIUserAbortError = class extends APIError {};
  }
  return { default: Anthropic };
});

const { runCommand } = await import("./singleNote");
const { resetClientCache } = await import("./adapters/claude");

beforeEach(() => {
  resetClientCache();
  mockCreate.mockClear();
  FakeNotice.messages.length = 0;
});

function toolUse(input: Record<string, unknown>) {
  return {
    content: [{ type: "tool_use", id: "tu_1", name: "submit_metadata", input }],
  };
}

function makeApp(opts: {
  frontmatter?: Record<string, unknown>;
  failWrites?: boolean;
  file?: { extension: string; path: string } | null;
}): App {
  const fm = { ...(opts.frontmatter ?? {}) };
  const file = "file" in opts ? opts.file : { extension: "md", path: "n.md" };
  return {
    workspace: { getActiveFile: () => file },
    metadataCache: { getFileCache: () => ({ frontmatter: fm }) },
    vault: { cachedRead: async () => "body", read: async () => "body" },
    fileManager: {
      processFrontMatter: async (
        _f: unknown,
        cb: (f: Record<string, unknown>) => void,
      ) => {
        if (opts.failWrites) throw new Error("vault is read-only");
        cb(fm);
      },
    },
  } as unknown as App;
}

const settings = (o: Partial<MetadataConfig> = {}) => ({
  ...DEFAULT_SETTINGS,
  anthropicApiKey: "sk-test",
  ...o,
});

// Excludes the transient "Generating metadata..." spinner, which is hidden in
// a finally and is not a message the user is left reading.
const shown = () =>
  FakeNotice.messages.filter((m) => m !== "Generating metadata...");

describe("one write failure is reported once, and named (#239)", () => {
  test("produces exactly one notice, not one per field", async () => {
    mockCreate.mockResolvedValueOnce(toolUse({ description: "d", title: "T" }));

    await runCommand(makeApp({ failWrites: true }), settings());

    // Before the split this read four: one per failed field from inside
    // metadata.ts, plus the wrapper's own.
    expect(shown()).toHaveLength(1);
  });

  test("names the write failure instead of calling it an unexpected error", async () => {
    mockCreate.mockResolvedValueOnce(toolUse({ description: "d", title: "T" }));

    await runCommand(makeApp({ failWrites: true }), settings());

    const message = shown()[0];
    // "Unexpected error" is the wording reserved for ClaudeApiError kind
    // "unknown". Using it here sent the user to check an API key that was fine.
    expect(message).not.toContain("Unexpected error");
    expect(message).toContain("frontmatter");
    expect(message).toContain("vault is read-only");
    expect(message).toContain("billed");
  });
});

describe("no skip is silent (#237)", () => {
  test("a fully populated note says so instead of nothing", async () => {
    const app = makeApp({
      frontmatter: { description: "d", title: "T" },
    });

    await runCommand(
      app,
      settings({
        descriptionPolicy: "preserve",
        titlePolicy: "preserve",
      }),
    );

    expect(mockCreate).not.toHaveBeenCalled();
    expect(shown()).toHaveLength(1);
    expect(shown()[0]).toContain("already populated");
  });

  // The sharper case: a request went out and was billed, and the old code said
  // nothing at all.
  test("a billed call that writes nothing says the request was billed", async () => {
    mockCreate.mockResolvedValueOnce(
      toolUse({ description: "   ", title: "" }),
    );

    await runCommand(makeApp({}), settings());

    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(shown()).toHaveLength(1);
    expect(shown()[0]).toContain("billed");
  });

  test("a cancel while the request is in flight says it may have been billed (#401)", async () => {
    const controller = new AbortController();
    mockCreate.mockImplementationOnce(async () => {
      controller.abort();
      // The SDK's own abort, as the real client throws it.
      const { default: Sdk } = await import("@anthropic-ai/sdk");
      throw new Sdk.APIUserAbortError();
    });

    await runCommand(makeApp({}), settings(), { signal: controller.signal });

    expect(shown()).toHaveLength(1);
    expect(shown()[0]).toContain("cancelled");
    expect(shown()[0]).toContain("after the request was started");
    expect(shown()[0]).toContain("may have been billed");
  });

  test("a cancellation after the call says it was billed (#390)", async () => {
    const controller = new AbortController();
    mockCreate.mockImplementationOnce(async () => {
      controller.abort();
      return toolUse({ description: "d", title: "T" });
    });

    await runCommand(makeApp({}), settings(), { signal: controller.signal });

    expect(shown()).toHaveLength(1);
    expect(shown()[0]).toContain("cancelled");
    expect(shown()[0]).toContain("billed");
  });

  // Writes through the app's processFrontMatter, then aborts; the first
  // write throws when `failFirst` is set (#395).
  function abortAfterFirstWrite(app: unknown, failFirst = false) {
    const controller = new AbortController();
    const fileManager = (
      app as {
        fileManager: {
          processFrontMatter: (
            f: unknown,
            cb: (fm: Record<string, unknown>) => void,
          ) => Promise<void>;
        };
      }
    ).fileManager;
    const original = fileManager.processFrontMatter.bind(fileManager);
    fileManager.processFrontMatter = async (f, cb) => {
      controller.abort();
      if (failFirst) throw new Error("vault is read-only.");
      await original(f, cb);
    };
    return controller.signal;
  }

  test("a cancel after a write names the fields left unwritten (#395)", async () => {
    mockCreate.mockResolvedValueOnce(toolUse({ description: "d", title: "T" }));
    const app = makeApp({});
    const signal = abortAfterFirstWrite(app);

    await runCommand(
      app,
      settings({ descriptionPolicy: "regenerate", titlePolicy: "regenerate" }),
      { signal },
    );

    expect(shown()).toHaveLength(1);
    expect(shown()[0]).toContain("ancelled");
    expect(shown()[0]).toContain("title");
    expect(shown()[0]).not.toContain("Unexpected");
  });

  test("a cancel after a write still names an unanswered kind (#395)", async () => {
    mockCreate.mockResolvedValueOnce(toolUse({ description: "d", title: "T" }));
    const app = makeApp({});
    const signal = abortAfterFirstWrite(app);

    await runCommand(
      app,
      settings({
        descriptionPolicy: "regenerate",
        titlePolicy: "regenerate",
        enableKind: true,
      }),
      { signal },
    );

    expect(shown()).toHaveLength(1);
    expect(shown()[0]).toContain("title");
    expect(shown()[0]).toContain("named no kind");
  });

  test("a failed write then a cancel names both the failure and the fields never reached (#395)", async () => {
    mockCreate.mockResolvedValueOnce(toolUse({ description: "d", title: "T" }));
    const app = makeApp({});
    const signal = abortAfterFirstWrite(app, true);

    await runCommand(
      app,
      settings({ descriptionPolicy: "regenerate", titlePolicy: "regenerate" }),
      { signal },
    );

    expect(shown()).toHaveLength(1);
    expect(shown()[0]).toContain("Could not write description");
    expect(shown()[0]).toContain("read-only.");
    expect(shown()[0]).not.toContain("..");
    expect(shown()[0]).toContain("billed");
    expect(shown()[0]).toContain("ancelled before title");
  });

  test("an answer the note already holds says the note is unchanged, not 'nothing usable' (#372, #390)", async () => {
    mockCreate.mockResolvedValueOnce(toolUse({ description: "d", title: "T" }));

    await runCommand(
      makeApp({ frontmatter: { description: "d", title: "T" } }),
      settings({ descriptionPolicy: "regenerate", titlePolicy: "regenerate" }),
    );

    expect(shown()).toHaveLength(1);
    expect(shown()[0]).toContain("unchanged");
    expect(shown()[0]).not.toContain("nothing usable");
    expect(shown()[0]).toContain("billed");
  });

  test("a missing API key is reported from the typed reason", async () => {
    await runCommand(makeApp({}), settings({ anthropicApiKey: "" }));

    expect(shown()).toHaveLength(1);
    expect(shown()[0]).toContain("API key");
  });

  test("a non-markdown file is reported from the typed reason", async () => {
    const app = makeApp({ file: { extension: "pdf", path: "n.pdf" } });

    await runCommand(app, settings());

    expect(shown()).toHaveLength(1);
    expect(shown()[0]).toContain("markdown");
  });

  test("no open file still has its own message", async () => {
    await runCommand(makeApp({ file: null }), settings());

    expect(shown()).toEqual(["Please open a file first"]);
  });
});

// A configuration problem, said as one: the "already populated" skip the
// pipeline would otherwise report sends the user looking at the note (#305).
describe("both fields disabled", () => {
  test("shows a notice naming the settings and makes no API call", async () => {
    await runCommand(
      makeApp({}),
      settings({
        enableDescription: false,
        enableTitle: false,
      }),
    );

    expect(shown()).toEqual([NO_FIELDS_ENABLED_MESSAGE]);
    expect(mockCreate).not.toHaveBeenCalled();
  });
});

describe("a kind the model cannot name (#322)", () => {
  test("names the field once, not as an unexpected error", async () => {
    mockCreate.mockResolvedValueOnce(
      toolUse({ description: "d", title: "T", kind: "essay" }),
    );

    await runCommand(makeApp({}), settings({ enableKind: true }));

    expect(shown()).toHaveLength(1);
    const message = shown()[0];
    expect(message).not.toContain("Unexpected error");
    expect(message).toContain("no kind from your list");
  });
});
