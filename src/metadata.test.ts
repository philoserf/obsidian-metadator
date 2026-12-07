import { beforeEach, describe, expect, mock, test } from "bun:test";
import type { App } from "obsidian";
import { IncompleteRunError } from "./errors";
import { DEFAULT_SETTINGS, type MetadataConfig } from "./settings";

// Mock Anthropic SDK to return controlled responses
const mockCreate = mock();

mock.module("@anthropic-ai/sdk", () => {
  // Takes the SDK's (status, error, message) and keeps the status, as its
  // status errors do.
  class APIError extends Error {
    status?: number;
    constructor(status?: unknown, _error?: unknown, message?: unknown) {
      super(typeof message === "string" ? message : undefined);
      if (typeof status === "number") this.status = status;
    }
  }
  class Anthropic {
    messages = { create: mockCreate };
    static AuthenticationError = class extends APIError {};
    static RateLimitError = class extends APIError {};
    // A status error, as the SDK has it: an APIError (#401).
    static InternalServerError = class extends APIError {};
    static APIError = APIError;
    // classifyError checks this before APIError; leaving it undefined makes
    // `instanceof undefined` throw from inside the adapter.
    static APIConnectionError = class extends APIError {};
    // What the SDK throws on an aborted signal (#401).
    static APIUserAbortError = class extends APIError {};
  }
  return { default: Anthropic };
});

// Import after mocking. stripSurroundingQuotes comes through here too rather
// than as a static import: a static one hoists above the mock.module call
// above, loading metadata.ts -> adapters/claude.ts -> the real SDK before the
// mock is installed.
const { generateMetadataForFile, stripSurroundingQuotes } = await import(
  "./metadata"
);
// The interactive wrapper is singleNote.ts's, but these suites assert on
// frontmatter outcomes rather than on notices, so they reach metadata.ts
// through it. The notice behavior itself is covered in singleNote.test.ts.
const { runCommand } = await import("./singleNote");
const { resetClientCache } = await import("./adapters/claude");
// claude.ts caches one Anthropic client per API key for the whole run, while
// mock.module is per-file. These suites use colliding keys, so without this a
// client built under another file's mocked SDK gets served here and its
// messages.create belongs to that file's mock.
beforeEach(() => {
  resetClientCache();
});

function toolUseResponse(input: Record<string, unknown>) {
  return {
    content: [
      {
        type: "tool_use",
        id: "tu_1",
        name: "submit_metadata",
        input,
      },
    ],
  };
}

function makeApp(opts: {
  file?: { extension: string } | null;
  frontmatter?: Record<string, unknown>;
  content?: string;
  // Number of leading processFrontMatter calls that should throw, simulating a
  // vault that has become unwritable. Writes go in `updates` order:
  // description, title.
  failWrites?: number;
  // When true, metadataCache hands back a *copy* of the frontmatter, the way
  // the real cache hands back its own parsed object rather than the one
  // processFrontMatter will later mutate. Needed to reproduce #178, where a
  // write decision made from the cached copy is applied to live data.
  snapshotCache?: boolean;
}): { app: App; fm: Record<string, unknown>; writes: () => number } {
  const fm = { ...(opts.frontmatter ?? {}) };
  const file = "file" in opts ? opts.file : { extension: "md" };
  let writeCalls = 0;

  const app = {
    workspace: {
      getActiveFile: () => file,
    },
    metadataCache: {
      getFileCache: () => ({
        frontmatter: opts.snapshotCache ? { ...fm } : fm,
      }),
    },
    vault: {
      read: async () => opts.content ?? "Some article content for testing.",
      cachedRead: async () =>
        opts.content ?? "Some article content for testing.",
    },
    fileManager: {
      processFrontMatter: async (
        _file: unknown,
        fn: (fm: Record<string, unknown>) => void,
      ) => {
        if (writeCalls++ < (opts.failWrites ?? 0)) {
          throw new Error("vault is read-only");
        }
        fn(fm);
      },
    },
  } as unknown as App;

  return { app, fm, writes: () => writeCalls };
}

function makeFile(path = "note.md"): { path: string; extension: string } {
  return { path, extension: "md" };
}

// The #178 live re-check is what `preserve` does; these suites used to get it
// from the old global preserve_existing default.
const PRESERVE_ALL = {
  descriptionPolicy: "preserve",
  titlePolicy: "preserve",
} as const;

function makeSettings(overrides: Partial<MetadataConfig> = {}): MetadataConfig {
  return {
    ...DEFAULT_SETTINGS,
    anthropicApiKey: "sk-test-key",
    ...overrides,
  };
}

describe("runCommand integration", () => {
  beforeEach(() => {
    mockCreate.mockClear();
  });

  test("full flow: generates and writes description and title", async () => {
    mockCreate.mockResolvedValueOnce(
      toolUseResponse({
        description: "A test article",
        title: "Test Title",
      }),
    );

    const { app, fm } = makeApp({});
    const settings = makeSettings();

    await runCommand(app, settings);

    expect(fm.description).toBe("A test article");
    expect(fm.title).toBe("Test Title");
  });

  // The effort override is for compare-models only. The plugin's one call
  // site must send each family's own effort, with debug logging on too, where
  // the call options are spread (#342).
  test.each([
    ["claude-sonnet-5", { effort: "low" }],
    ["claude-fable-5-1", { effort: "low" }],
    // Sends none, so a call site that hard-coded an effort would fail here.
    ["claude-haiku-4-5", undefined],
  ])("sends %s its family's own effort", async (model, expected) => {
    mockCreate.mockResolvedValueOnce(
      toolUseResponse({ description: "d", title: "t" }),
    );
    const { app } = makeApp({});
    await runCommand(
      app,
      makeSettings({ anthropicModel: model, debugLogging: true }),
    );

    const req = mockCreate.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(req.output_config).toEqual(expected);
    expect("output_config" in req).toBe(expected !== undefined);
  });

  test("skips when no file is open", async () => {
    const { app } = makeApp({ file: null });
    const settings = makeSettings();

    // Should not throw, just show notice
    await runCommand(app, settings);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  test("skips non-markdown files", async () => {
    const { app } = makeApp({ file: { extension: "pdf" } });
    const settings = makeSettings();

    await runCommand(app, settings);
    // mockCreate should not be called for non-markdown
  });

  test("skips when API key is missing", async () => {
    const { app } = makeApp({});
    const settings = makeSettings({ anthropicApiKey: "" });

    await runCommand(app, settings);
    // Should not call API without a key
  });

  test("preserve_existing skips populated fields", async () => {
    mockCreate.mockResolvedValueOnce(
      toolUseResponse({
        description: "new desc",
        title: "New Title",
      }),
    );

    const { app, fm } = makeApp({
      frontmatter: {
        description: "existing desc",
      },
    });
    const settings = makeSettings(PRESERVE_ALL);

    await runCommand(app, settings);

    // Description should be kept
    expect(fm.description).toBe("existing desc");
    // Title was empty, so it gets populated
    expect(fm.title).toBe("New Title");
  });

  test("regenerate overwrites populated fields", async () => {
    mockCreate.mockResolvedValueOnce(
      toolUseResponse({
        description: "new desc",
        title: "New Title",
      }),
    );

    const { app, fm } = makeApp({
      frontmatter: {
        description: "old desc",
        title: "Old Title",
      },
    });
    const settings = makeSettings({
      descriptionPolicy: "regenerate",
      titlePolicy: "regenerate",
    });

    await runCommand(app, settings);

    expect(fm.description).toBe("new desc");
    expect(fm.title).toBe("New Title");
  });

  test("each field's policy is independent of the others (#252)", async () => {
    mockCreate.mockResolvedValueOnce(
      toolUseResponse({
        description: "new desc",
        title: "New Title",
      }),
    );

    const { app, fm } = makeApp({
      frontmatter: {
        description: "old desc",
        title: "Load-Bearing Title",
      },
    });

    // The bind #252 exists to break: refreshing one field used to require
    // always_regenerate, which also rewrote every title unconditionally.
    await runCommand(
      app,
      makeSettings({
        descriptionPolicy: "regenerate",
        titlePolicy: "preserve",
      }),
    );

    expect(fm.description).toBe("new desc");
    expect(fm.title).toBe("Load-Bearing Title");
  });

  test("strips surrounding quotes from generated title before writing", async () => {
    mockCreate.mockResolvedValueOnce(
      toolUseResponse({
        description: "desc",
        title: '"Quoted Title"',
      }),
    );

    const { app, fm } = makeApp({});
    await runCommand(app, makeSettings());

    expect(fm.title).toBe("Quoted Title");
  });

  test("does not generate title when enableTitle is false", async () => {
    mockCreate.mockResolvedValueOnce(toolUseResponse({ description: "desc" }));

    const { app, fm } = makeApp({});
    const settings = makeSettings({ enableTitle: false });

    await runCommand(app, settings);

    expect(fm.description).toBe("desc");
    expect(fm.title).toBeUndefined();
  });

  test("passes abort signal to API call when provided", async () => {
    mockCreate.mockResolvedValueOnce(
      toolUseResponse({ description: "desc", title: "T" }),
    );
    const controller = new AbortController();
    const { app } = makeApp({});

    await runCommand(app, makeSettings(), { signal: controller.signal });

    expect(mockCreate).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        signal: controller.signal,
      }),
    );
  });

  test("skips when abort signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort("plugin_unloaded");
    const { app, fm } = makeApp({});

    await runCommand(app, makeSettings(), { signal: controller.signal });

    expect(mockCreate).not.toHaveBeenCalled();
    expect(fm.description).toBeUndefined();
    expect(fm.title).toBeUndefined();
  });

  test("returns error result with ClaudeApiError when model returns no tool_use block", async () => {
    mockCreate.mockResolvedValueOnce({
      content: [
        {
          type: "text",
          text: "I refuse to use the tool.",
        },
      ],
    });

    const { app, fm } = makeApp({});
    const file = makeFile();

    const result = await generateMetadataForFile(
      app,
      file as never,
      makeSettings(),
    );

    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect((result.error as Error).name).toBe("ClaudeApiError");
    }
    expect(fm.description).toBeUndefined();
  });

  test("maps abort rejection to skipped result", async () => {
    mockCreate.mockImplementationOnce(
      (_body: unknown, requestOpts: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          if (requestOpts.signal?.aborted) {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
            return;
          }
          requestOpts.signal?.addEventListener(
            "abort",
            () => {
              const error = new Error("aborted");
              error.name = "AbortError";
              reject(error);
            },
            { once: true },
          );
        }),
    );
    const controller = new AbortController();
    const { app } = makeApp({});
    const file = makeFile();

    const run = generateMetadataForFile(app, file as never, makeSettings(), {
      signal: controller.signal,
    });
    controller.abort("plugin_unloaded");

    const result = await run;
    expect(result.kind).toBe("skipped");
    if (result.kind === "skipped") {
      expect(result.reason).toBe("cancelled");
    }
  });
});

describe("a cancel while the request is in flight (#401)", () => {
  beforeEach(() => {
    mockCreate.mockClear();
  });

  test("is reported as possibly billed, not as a plain cancel", async () => {
    const controller = new AbortController();
    mockCreate.mockImplementationOnce(async () => {
      controller.abort("plugin_unloaded");
      // The SDK's own abort, as the real client throws it.
      const { default: Sdk } = await import("@anthropic-ai/sdk");
      throw new Sdk.APIUserAbortError();
    });
    const { app } = makeApp({});

    const result = await generateMetadataForFile(
      app,
      makeFile() as never,
      makeSettings(),
      { signal: controller.signal },
    );

    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      kind: "skipped",
      reason: "cancelled_during_call",
    });
  });

  test("anything that fails once the answer is in is reported as itself, though a cancel landed with it", async () => {
    const controller = new AbortController();
    mockCreate.mockImplementationOnce(async () => {
      controller.abort("plugin_unloaded");
      // Reading the usage for the debug log throws, not a ClaudeApiError, after
      // the answer arrived.
      return {
        ...toolUseResponse({ description: "D", title: "T" }),
        usage: {
          get input_tokens(): number {
            throw new TypeError("usage unreadable");
          },
          output_tokens: 1,
        },
      };
    });
    const { app } = makeApp({});

    const result = await generateMetadataForFile(
      app,
      makeFile() as never,
      makeSettings({ debugLogging: true }),
      { signal: controller.signal },
    );

    expect(result.kind).toBe("error");
  });

  test("a failure after the answer, outside the adapter, is reported as itself under a cancel", async () => {
    const controller = new AbortController();
    let answered = false;
    mockCreate.mockImplementationOnce(async () => {
      answered = true;
      return toolUseResponse({ description: "D", title: "T" });
    });
    const { app } = makeApp({});
    const cache = (app as unknown as { metadataCache: Record<string, unknown> })
      .metadataCache;
    const read = cache.getFileCache as (f: unknown) => unknown;
    // The first read after the answer is where the cancel lands and the read
    // fails.
    cache.getFileCache = (f: unknown) => {
      if (answered) {
        controller.abort("plugin_unloaded");
        throw new Error("cache gone");
      }
      return read(f);
    };

    const result = await generateMetadataForFile(
      app,
      makeFile() as never,
      makeSettings(),
      { signal: controller.signal },
    );

    expect(result).toMatchObject({ kind: "error", reason: "cache gone" });
  });

  test("a server's rejection is reported as itself, though a cancel landed with it", async () => {
    const controller = new AbortController();
    mockCreate.mockImplementationOnce(async () => {
      controller.abort("plugin_unloaded");
      const { default: Sdk } = await import("@anthropic-ai/sdk");
      throw new Sdk.AuthenticationError(
        401,
        undefined,
        "bad key",
        new Headers(),
      );
    });
    const { app } = makeApp({});

    const result = await generateMetadataForFile(
      app,
      makeFile() as never,
      makeSettings(),
      { signal: controller.signal },
    );

    expect(result.kind).toBe("error");
  });

  test("a transport failure under a cancel stays a cancel", async () => {
    const controller = new AbortController();
    mockCreate.mockImplementationOnce(async () => {
      controller.abort("plugin_unloaded");
      const { default: Sdk } = await import("@anthropic-ai/sdk");
      throw new Sdk.APIConnectionError({ message: "socket closed" });
    });
    const { app } = makeApp({});

    const result = await generateMetadataForFile(
      app,
      makeFile() as never,
      makeSettings(),
      { signal: controller.signal },
    );

    expect(result).toMatchObject({
      kind: "skipped",
      reason: "cancelled_during_call",
    });
  });

  test("a note that fails to read is reported as itself, though a cancel landed with it", async () => {
    const controller = new AbortController();
    const { app } = makeApp({});
    const vault = (app as unknown as { vault: Record<string, unknown> }).vault;
    const read = async () => {
      controller.abort("plugin_unloaded");
      throw new Error("file is gone");
    };
    vault.read = read;
    vault.cachedRead = read;

    const result = await generateMetadataForFile(
      app,
      makeFile() as never,
      makeSettings(),
      { signal: controller.signal },
    );

    expect(result).toMatchObject({ kind: "error", reason: "file is gone" });
  });

  test("a cancel while the note is read, before sending, is a plain cancel", async () => {
    const controller = new AbortController();
    const { app } = makeApp({});
    const vault = (app as unknown as { vault: Record<string, unknown> }).vault;
    const read = async () => {
      controller.abort("plugin_unloaded");
      return "Some article content for testing.";
    };
    vault.read = read;
    vault.cachedRead = read;
    // As the SDK does with an already-aborted signal: refuse without sending.
    mockCreate.mockImplementationOnce(async () => {
      const { default: Sdk } = await import("@anthropic-ai/sdk");
      throw new Sdk.APIUserAbortError();
    });

    const result = await generateMetadataForFile(
      app,
      makeFile() as never,
      makeSettings(),
      { signal: controller.signal },
    );

    expect(result).toMatchObject({ kind: "skipped", reason: "cancelled" });
  });

  test("the debug log names a cancel as an abort", async () => {
    const controller = new AbortController();
    mockCreate.mockImplementationOnce(async () => {
      controller.abort("plugin_unloaded");
      const { default: Sdk } = await import("@anthropic-ai/sdk");
      throw new Sdk.APIUserAbortError();
    });
    const { app } = makeApp({});
    const logged: unknown[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => {
      logged.push(args[1]);
    };
    try {
      await generateMetadataForFile(
        app,
        makeFile() as never,
        makeSettings({ debugLogging: true }),
        { signal: controller.signal },
      );
    } finally {
      console.log = original;
    }

    expect(logged).toContainEqual(
      expect.objectContaining({
        event: "claude_request_failed",
        errorKind: "aborted",
      }),
    );
  });

  test("an answer that failed validation is reported, though a cancel landed with it", async () => {
    const controller = new AbortController();
    mockCreate.mockImplementationOnce(async () => {
      controller.abort("plugin_unloaded");
      return { stop_reason: "end_turn", content: [] };
    });
    const { app } = makeApp({});

    const result = await generateMetadataForFile(
      app,
      makeFile() as never,
      makeSettings(),
      { signal: controller.signal },
    );

    expect(result.kind).toBe("error");
  });
});

describe("concurrent edits during the API call (#178)", () => {
  beforeEach(() => {
    mockCreate.mockClear();
  });

  test("preserve does not overwrite a field the user filled in mid-request", async () => {
    const { app, fm } = makeApp({ frontmatter: {}, snapshotCache: true });

    // The note is empty when the request starts, so the pre-call snapshot says
    // "description is empty, safe to write". While the request is in flight the
    // user types a description into the open note.
    mockCreate.mockImplementationOnce(async () => {
      fm.description = "what the user typed";
      return toolUseResponse({
        description: "what Claude generated",
        title: "Generated Title",
      });
    });

    await runCommand(app, makeSettings(PRESERVE_ALL));

    expect(fm.description).toBe("what the user typed");
    // Fields the user did not touch are still filled in.
    expect(fm.title).toBe("Generated Title");
  });

  test("preserve does not open the file for a field it is keeping", async () => {
    // processFrontMatter serializes and writes the file back on every call,
    // whether or not the callback mutates anything. Calling it for a field we
    // have already decided to leave alone cost an mtime bump and a vault
    // modify event per skipped field, per file (#185).
    //
    // title is empty so generation still runs; description is populated, so
    // under preserve it resolves to keep. Exactly one write should reach the
    // file — before the fix there were two.
    const { app, writes } = makeApp({
      frontmatter: {
        description: "existing description",
      },
      snapshotCache: true,
    });

    mockCreate.mockResolvedValueOnce(
      toolUseResponse({
        description: "generated",
        title: "Generated",
      }),
    );

    await runCommand(app, makeSettings(PRESERVE_ALL));

    expect(writes()).toBe(1);
  });

  test("regenerate does not open the file when the answer matches the note (#372)", async () => {
    // The same cost as #185, under the other policy: the note already holds
    // exactly what the model returns, so writing it changes nothing but the
    // file's mtime, a modify event and a Sync change.
    const { app, writes } = makeApp({
      frontmatter: { description: "same", title: "Same" },
      snapshotCache: true,
    });
    mockCreate.mockResolvedValueOnce(
      toolUseResponse({ description: "same", title: "Same" }),
    );

    const result = await generateMetadataForFile(
      app,
      makeFile() as never,
      makeSettings({
        descriptionPolicy: "regenerate",
        titlePolicy: "regenerate",
      }),
    );

    expect(writes()).toBe(0);
    // Its own reason: the model answered, and the answer was already there.
    expect(result).toMatchObject({ kind: "skipped", reason: "unchanged" });
  });

  test("a dry run lists a blank answer as missing, as a real run reports it (#390)", async () => {
    const { app } = makeApp({ frontmatter: {}, snapshotCache: true });
    mockCreate.mockResolvedValueOnce(
      toolUseResponse({ description: "", title: "T" }),
    );

    const result = await generateMetadataForFile(
      app,
      makeFile() as never,
      makeSettings({
        descriptionPolicy: "regenerate",
        titlePolicy: "regenerate",
      }),
      { dryRun: true },
    );

    expect(result).toMatchObject({
      kind: "preview",
      proposed: { title: "T" },
      missing: ["description"],
    });
  });

  test("a dry run lists a field whose answer matches the note as unchanged (#372)", async () => {
    const { app } = makeApp({
      frontmatter: { description: "same", title: "Old" },
      snapshotCache: true,
    });
    mockCreate.mockResolvedValueOnce(
      toolUseResponse({ description: "same", title: "New" }),
    );

    const result = await generateMetadataForFile(
      app,
      makeFile() as never,
      makeSettings({
        descriptionPolicy: "regenerate",
        titlePolicy: "regenerate",
      }),
      { dryRun: true },
    );

    expect(result).toMatchObject({
      kind: "preview",
      proposed: { title: "New" },
      unchanged: ["description"],
    });
  });

  test("unchanged is judged on the note after the call, not the snapshot (#372)", async () => {
    // The snapshot holds the answer, but the user edited the field during the
    // call. Regenerate's answer must still be written, not dropped as already
    // there.
    const { app, fm } = makeApp({
      frontmatter: { description: "d", title: "T" },
      snapshotCache: true,
    });
    mockCreate.mockImplementationOnce(async () => {
      fm.description = "typed during the call";
      return toolUseResponse({ description: "d", title: "T" });
    });

    const result = await generateMetadataForFile(
      app,
      makeFile() as never,
      makeSettings({
        descriptionPolicy: "regenerate",
        titlePolicy: "regenerate",
      }),
    );

    expect(fm.description).toBe("d");
    expect(result).toMatchObject({ kind: "changed" });
  });

  test("a preserve field filled during the call is kept, and the run says the note holds it (#390)", async () => {
    // Empty in the snapshot, so the call asked for it; typed by the user
    // while the call ran. The write-time check would refuse the write anyway; the
    // plan must not count it as a write the model failed to supply.
    const { app, fm, writes } = makeApp({
      frontmatter: { title: "" },
      snapshotCache: true,
    });
    mockCreate.mockImplementationOnce(async () => {
      fm.title = "typed during the call";
      return toolUseResponse({ title: "Model Title" });
    });

    const result = await generateMetadataForFile(
      app,
      makeFile() as never,
      makeSettings({ enableDescription: false, titlePolicy: "preserve" }),
    );

    expect(fm.title).toBe("typed during the call");
    expect(writes()).toBe(0);
    expect(result).toMatchObject({ kind: "skipped", reason: "unchanged" });
  });

  test("a dry run does not propose a preserve field filled during the call (#390)", async () => {
    const { app, fm } = makeApp({
      frontmatter: { title: "" },
      snapshotCache: true,
    });
    mockCreate.mockImplementationOnce(async () => {
      fm.title = "typed during the call";
      return toolUseResponse({ title: "Model Title" });
    });

    const result = await generateMetadataForFile(
      app,
      makeFile() as never,
      makeSettings({ enableDescription: false, titlePolicy: "preserve" }),
      { dryRun: true },
    );

    expect(result).toMatchObject({
      kind: "preview",
      proposed: {},
      unchanged: ["title"],
    });
  });

  test("a preserve write refused at write time is unchanged, not nothing usable (#390)", async () => {
    // The metadata cache lags the editor: the plan sees the field empty, the
    // write-time re-check sees the user's value and refuses.
    const { app, fm } = makeApp({
      frontmatter: { title: "" },
      snapshotCache: true,
    });
    mockCreate.mockResolvedValueOnce(toolUseResponse({ title: "Model Title" }));
    const fileManager = app.fileManager as unknown as {
      processFrontMatter: (
        f: unknown,
        fn: (fm: Record<string, unknown>) => void,
      ) => Promise<void>;
    };
    const original = fileManager.processFrontMatter.bind(fileManager);
    fileManager.processFrontMatter = async (f, fn) => {
      fm.title = "typed, not yet in the cache";
      return original(f, fn);
    };

    const result = await generateMetadataForFile(
      app,
      makeFile() as never,
      makeSettings({ enableDescription: false, titlePolicy: "preserve" }),
    );

    expect(fm.title).toBe("typed, not yet in the cache");
    expect(result).toMatchObject({ kind: "skipped", reason: "unchanged" });
  });

  // Populated under preserve in the snapshot, so kind was not in play; cleared
  // while the call ran, and the model names nothing from the list (#394).
  function kindClearedDuringCall() {
    const { app, fm } = makeApp({
      frontmatter: { kind: "journal", description: "" },
      snapshotCache: true,
    });
    mockCreate.mockImplementationOnce(async () => {
      delete fm.kind;
      return toolUseResponse({ description: "D", kind: "essay" });
    });
    const settings = makeSettings({
      enableTitle: false,
      descriptionPolicy: "regenerate",
      enableKind: true,
      kindPolicy: "preserve",
      kindValues: ["log", "note"],
    });
    return { app, settings };
  }

  test("a kind the run was never asked to write is not unanswered when the user clears it during the call (#394)", async () => {
    const { app, settings } = kindClearedDuringCall();
    const result = await generateMetadataForFile(
      app,
      makeFile() as never,
      settings,
    );
    expect(result).toMatchObject({ kind: "changed" });
  });

  test("nor an off-list kind under regenerate that the user clears during the call (#394)", async () => {
    const { app, fm } = makeApp({
      frontmatter: { kind: "journal", description: "" },
      snapshotCache: true,
    });
    mockCreate.mockImplementationOnce(async () => {
      delete fm.kind;
      return toolUseResponse({ description: "D", kind: "essay" });
    });
    const result = await generateMetadataForFile(
      app,
      makeFile() as never,
      makeSettings({
        enableTitle: false,
        descriptionPolicy: "regenerate",
        enableKind: true,
        kindPolicy: "regenerate",
        kindValues: ["log", "note"],
      }),
    );
    expect(result).toMatchObject({ kind: "changed" });
  });

  test("nor in a dry run's preview (#394)", async () => {
    const { app, settings } = kindClearedDuringCall();
    const result = await generateMetadataForFile(
      app,
      makeFile() as never,
      settings,
      { dryRun: true },
    );
    expect(result).toMatchObject({
      kind: "preview",
      proposed: { description: "D" },
      unanswered: [],
    });
  });

  test("regenerate never overwrites an off-list choice typed during the call, though the cache lags (#393)", async () => {
    // The plan sees the listed value the cache still holds; only the write
    // sees the off-list value the user typed during the call.
    const { app, fm } = makeApp({
      frontmatter: { kind: "log" },
      snapshotCache: true,
    });
    mockCreate.mockResolvedValueOnce(toolUseResponse({ kind: "note" }));
    const fileManager = app.fileManager as unknown as {
      processFrontMatter: (
        f: unknown,
        fn: (fm: Record<string, unknown>) => void,
      ) => Promise<void>;
    };
    const original = fileManager.processFrontMatter.bind(fileManager);
    fileManager.processFrontMatter = async (f, fn) => {
      fm.kind = "journal";
      return original(f, fn);
    };

    const result = await generateMetadataForFile(
      app,
      makeFile() as never,
      makeSettings({
        enableDescription: false,
        enableTitle: false,
        enableKind: true,
        kindPolicy: "regenerate",
        kindValues: ["log", "note"],
      }),
    );

    expect(fm.kind).toBe("journal");
    expect(result).toMatchObject({ kind: "skipped", reason: "unchanged" });
  });

  test("a blank answer beside a kept field is nothing usable, not unchanged (#390)", async () => {
    const { app, fm } = makeApp({
      frontmatter: { description: "", title: "" },
      snapshotCache: true,
    });
    mockCreate.mockImplementationOnce(async () => {
      fm.title = "typed during the call";
      return toolUseResponse({ description: "", title: "Model Title" });
    });

    const result = await generateMetadataForFile(
      app,
      makeFile() as never,
      makeSettings({
        descriptionPolicy: "regenerate",
        titlePolicy: "preserve",
      }),
    );

    expect(result).toMatchObject({
      kind: "skipped",
      reason: "nothing_written",
    });
  });

  test("a field filled during the call is kept whether or not the model answered it (#390)", async () => {
    const { app, fm } = makeApp({
      frontmatter: { title: "" },
      snapshotCache: true,
    });
    mockCreate.mockImplementationOnce(async () => {
      fm.title = "typed during the call";
      return toolUseResponse({ title: "" });
    });

    const result = await generateMetadataForFile(
      app,
      makeFile() as never,
      makeSettings({ enableDescription: false, titlePolicy: "preserve" }),
    );

    expect(result).toMatchObject({ kind: "skipped", reason: "unchanged" });
  });

  // Each field ends written, kept, blank, none or not reached, and the reason
  // follows from those (#390): an abort that leaves a field unwritten after a
  // billed call is its own reason, never a verdict on the answer.
  function abortAtLiveRead(app: unknown, controller: AbortController) {
    let answered = false;
    const cache = (app as { metadataCache: unknown }).metadataCache as {
      getFileCache: (f: unknown) => unknown;
    };
    const read = cache.getFileCache.bind(cache);
    cache.getFileCache = (f) => {
      if (answered) controller.abort();
      return read(f);
    };
    return () => {
      answered = true;
    };
  }

  test("a run cancelled between planning and writing says it was billed (#390)", async () => {
    const { app } = makeApp({
      frontmatter: { title: "" },
      snapshotCache: true,
    });
    const controller = new AbortController();
    const answer = abortAtLiveRead(app, controller);
    mockCreate.mockImplementationOnce(async () => {
      answer();
      return toolUseResponse({ title: "Model Title" });
    });

    const result = await generateMetadataForFile(
      app,
      makeFile() as never,
      makeSettings({ enableDescription: false, titlePolicy: "preserve" }),
      { signal: controller.signal },
    );

    expect(result).toMatchObject({
      kind: "skipped",
      reason: "cancelled_after_call",
    });
  });

  test("an abort as the answer arrives is a billed cancellation, not nothing usable (#390)", async () => {
    const { app } = makeApp({
      frontmatter: { title: "" },
      snapshotCache: true,
    });
    const controller = new AbortController();
    mockCreate.mockImplementationOnce(async () => {
      controller.abort();
      return toolUseResponse({ title: "Model Title" });
    });

    const result = await generateMetadataForFile(
      app,
      makeFile() as never,
      makeSettings({ enableDescription: false, titlePolicy: "preserve" }),
      { signal: controller.signal },
    );

    expect(result).toMatchObject({
      kind: "skipped",
      reason: "cancelled_after_call",
    });
  });

  test("a cancel before any write still reports an unanswered kind beside it (#390, #395)", async () => {
    const { app } = makeApp({
      frontmatter: { title: "", kind: "" },
      snapshotCache: true,
    });
    const controller = new AbortController();
    const answer = abortAtLiveRead(app, controller);
    mockCreate.mockImplementationOnce(async () => {
      answer();
      return toolUseResponse({ title: "Model Title" });
    });

    const result = await generateMetadataForFile(
      app,
      makeFile() as never,
      makeSettings({
        enableDescription: false,
        titlePolicy: "preserve",
        enableKind: true,
      }),
      { signal: controller.signal },
    );

    expect(result).toMatchObject({
      kind: "error",
      error: { unreached: ["title"], unanswered: ["kind"], written: false },
    });
  });

  test("an abort after every write has run does not undo the outcome (#390)", async () => {
    const { app, fm } = makeApp({
      frontmatter: { title: "" },
      snapshotCache: true,
    });
    const controller = new AbortController();
    mockCreate.mockResolvedValueOnce(toolUseResponse({ title: "Model Title" }));
    const fileManager = app.fileManager as unknown as {
      processFrontMatter: (
        f: unknown,
        fn: (fm: Record<string, unknown>) => void,
      ) => Promise<void>;
    };
    const original = fileManager.processFrontMatter.bind(fileManager);
    fileManager.processFrontMatter = async (f, fn) => {
      fm.title = "typed, not yet in the cache";
      await original(f, fn);
      controller.abort();
    };

    const result = await generateMetadataForFile(
      app,
      makeFile() as never,
      makeSettings({ enableDescription: false, titlePolicy: "preserve" }),
      { signal: controller.signal },
    );

    expect(result).toMatchObject({ kind: "skipped", reason: "unchanged" });
  });

  test("a cancel after the first write names the fields it never reached (#395)", async () => {
    const { app, fm } = makeApp({
      frontmatter: { description: "", title: "" },
      snapshotCache: true,
    });
    const controller = new AbortController();
    mockCreate.mockResolvedValueOnce(
      toolUseResponse({ description: "D", title: "T" }),
    );
    const fileManager = app.fileManager as unknown as {
      processFrontMatter: (
        f: unknown,
        fn: (fm: Record<string, unknown>) => void,
      ) => Promise<void>;
    };
    const original = fileManager.processFrontMatter.bind(fileManager);
    fileManager.processFrontMatter = async (f, fn) => {
      await original(f, fn);
      controller.abort();
    };

    const result = await generateMetadataForFile(
      app,
      makeFile() as never,
      makeSettings({
        descriptionPolicy: "regenerate",
        titlePolicy: "regenerate",
      }),
      { signal: controller.signal },
    );

    expect(fm).toMatchObject({ description: "D", title: "" });
    expect(result).toMatchObject({
      kind: "error",
      reason: expect.stringContaining("(other fields were written)"),
    });
    const error = (result as { error: unknown }).error;
    expect(error).toBeInstanceOf(IncompleteRunError);
    expect(error).toMatchObject({
      failed: [],
      unreached: ["title"],
      unanswered: [],
      written: true,
    });
  });

  test("a valid 'none' is an answer, not nothing usable (#390)", async () => {
    const { app } = makeApp({ frontmatter: {}, snapshotCache: true });
    mockCreate.mockResolvedValueOnce(toolUseResponse({ eyebrow: "" }));

    const result = await generateMetadataForFile(
      app,
      makeFile() as never,
      makeSettings({
        enableDescription: false,
        enableTitle: false,
        enableEyebrow: true,
        eyebrowPolicy: "regenerate",
      }),
    );

    expect(result).toMatchObject({ kind: "skipped", reason: "unchanged" });
  });

  test("regenerate keeps an off-list kind typed during the call (#390)", async () => {
    // A choice field never replaces a value off its list, under either
    // policy; the note after the call is what that rule reads.
    const { app, fm } = makeApp({
      frontmatter: { kind: "log" },
      snapshotCache: true,
    });
    mockCreate.mockImplementationOnce(async () => {
      fm.kind = "journal";
      return toolUseResponse({ kind: "writing" });
    });

    const result = await generateMetadataForFile(
      app,
      makeFile() as never,
      makeSettings({
        enableDescription: false,
        enableTitle: false,
        enableKind: true,
        kindPolicy: "regenerate",
      }),
    );

    expect(fm.kind).toBe("journal");
    expect(result).toMatchObject({ kind: "skipped", reason: "unchanged" });
  });

  test("regenerate still writes a value that differs (#372)", async () => {
    const { app, fm, writes } = makeApp({
      frontmatter: { description: "old", title: "Same" },
      snapshotCache: true,
    });
    mockCreate.mockResolvedValueOnce(
      toolUseResponse({ description: "new", title: "Same" }),
    );

    const result = await generateMetadataForFile(
      app,
      makeFile() as never,
      makeSettings({
        descriptionPolicy: "regenerate",
        titlePolicy: "regenerate",
      }),
    );

    expect(fm.description).toBe("new");
    expect(writes()).toBe(1);
    expect(result).toMatchObject({ kind: "changed" });
  });

  test("preserve keeps a field whose value is 0 or false", async () => {
    // Falsy but present. isEmptyValue used to report both as empty, so
    // shouldGenerate sent the note to the API and the write-time re-check
    // then overwrote the very values it exists to protect (#201).
    const { app, fm } = makeApp({
      frontmatter: { description: 0, title: false },
      snapshotCache: true,
    });

    const result = await generateMetadataForFile(
      app,
      makeFile() as never,
      makeSettings(PRESERVE_ALL),
    );

    expect(result).toMatchObject({
      kind: "skipped",
      reason: "already_populated",
    });
    expect(mockCreate).not.toHaveBeenCalled();
    expect(fm.description).toBe(0);
    expect(fm.title).toBe(false);
  });

  test("the live re-check keeps a 0 too, while the empty field is filled", async () => {
    const { app, fm } = makeApp({
      frontmatter: { description: 0 },
      snapshotCache: true,
    });

    mockCreate.mockResolvedValueOnce(
      toolUseResponse({
        description: "what Claude generated",
        title: "Generated Title",
      }),
    );

    await runCommand(app, makeSettings(PRESERVE_ALL));

    expect(fm.description).toBe(0);
    expect(fm.title).toBe("Generated Title");
  });

  test("regenerate still overwrites, since the user asked for it", async () => {
    const { app, fm } = makeApp({ frontmatter: {}, snapshotCache: true });

    mockCreate.mockImplementationOnce(async () => {
      fm.description = "what the user typed";
      return toolUseResponse({
        description: "what Claude generated",
        title: "Generated Title",
      });
    });

    await runCommand(
      app,
      makeSettings({
        descriptionPolicy: "regenerate",
        titlePolicy: "regenerate",
      }),
    );

    expect(fm.description).toBe("what Claude generated");
  });
});

describe("failed frontmatter writes (#187)", () => {
  beforeEach(() => {
    mockCreate.mockClear();
  });

  test("all writes failing reports an error, not a skip", async () => {
    mockCreate.mockResolvedValueOnce(
      toolUseResponse({
        description: "A test article",
        title: "Test Title",
      }),
    );
    const { app, fm } = makeApp({ failWrites: 2 });

    const result = await generateMetadataForFile(
      app,
      makeFile() as unknown as Parameters<typeof generateMetadataForFile>[1],
      makeSettings(),
    );

    expect(result.kind).toBe("error");
    expect(fm.description).toBeUndefined();
    if (result.kind === "error") {
      expect(result.reason).toContain("failed to write frontmatter");
      expect(result.reason).toContain("description");
      expect(result.reason).not.toContain("other fields were written");
    }
  });

  test("a partial write failure is still reported as an error", async () => {
    mockCreate.mockResolvedValueOnce(
      toolUseResponse({
        description: "A test article",
        title: "Test Title",
      }),
    );
    const { app, fm } = makeApp({ failWrites: 1 });

    const result = await generateMetadataForFile(
      app,
      makeFile() as unknown as Parameters<typeof generateMetadataForFile>[1],
      makeSettings(),
    );

    expect(result.kind).toBe("error");
    expect(fm.title).toBe("Test Title");
    if (result.kind === "error") {
      expect(result.reason).toContain("other fields were written");
    }
  });

  test("a quoted-empty title and a blank description write nothing", async () => {
    // `""` is truthy and survives validateMetadataInput, but
    // stripSurroundingQuotes unwraps it to "". Guarding on the raw string wrote
    // an empty title and reported "Metadata updated successfully"; the same
    // holds for a whitespace-only description.
    mockCreate.mockResolvedValueOnce(
      toolUseResponse({ description: "   ", title: '""' }),
    );
    const { app, fm, writes } = makeApp({});

    const result = await generateMetadataForFile(
      app,
      makeFile() as unknown as Parameters<typeof generateMetadataForFile>[1],
      makeSettings(),
    );

    expect("title" in fm).toBe(false);
    expect("description" in fm).toBe(false);
    expect(writes()).toBe(0);
    expect(result.kind).toBe("skipped");
  });

  test("a genuine no-op is still reported as skipped", async () => {
    // The model returned nothing usable, so no write is even attempted — the
    // case "skipped: no changes" is supposed to describe.
    mockCreate.mockResolvedValueOnce(
      toolUseResponse({ description: "", title: "" }),
    );
    const { app } = makeApp({});

    const result = await generateMetadataForFile(
      app,
      makeFile() as unknown as Parameters<typeof generateMetadataForFile>[1],
      makeSettings(),
    );

    expect(result.kind).toBe("skipped");
    if (result.kind === "skipped") {
      expect(result.reason).toBe("nothing_written");
    }
  });
});

describe("stripSurroundingQuotes", () => {
  test("unwraps a genuinely quoted title", () => {
    expect(stripSurroundingQuotes('"A Quoted Title"')).toBe("A Quoted Title");
    expect(stripSurroundingQuotes("'A Quoted Title'")).toBe("A Quoted Title");
  });

  test("leaves a title that merely opens and closes with quoted phrases", () => {
    // The old check was "first char is a quote and last char is a quote",
    // which this satisfies while not being a quoted string.
    expect(stripSurroundingQuotes('"Hello" and "Goodbye"')).toBe(
      '"Hello" and "Goodbye"',
    );
    expect(stripSurroundingQuotes("'Tis the season, said 'Bob'")).toBe(
      "'Tis the season, said 'Bob'",
    );
  });

  test("a different delimiter inside is not a reason to leave it wrapped", () => {
    expect(stripSurroundingQuotes(`"It's here"`)).toBe("It's here");
    expect(stripSurroundingQuotes(`'He said "hi"'`)).toBe('He said "hi"');
  });

  test("an apostrophe inside a word does not block unwrapping", () => {
    expect(stripSurroundingQuotes("'It's a Wonderful Life'")).toBe(
      "It's a Wonderful Life",
    );
    expect(stripSurroundingQuotes("'Don't Look Up'")).toBe("Don't Look Up");
  });

  test("a quote-shaped apostrophe still blocks it", () => {
    // 'Bob' opens after a space, so this is the ambiguous shape, not a
    // contraction.
    expect(stripSurroundingQuotes("'Tis the season, said 'Bob'")).toBe(
      "'Tis the season, said 'Bob'",
    );
  });

  test("genuinely ambiguous nesting is left alone in both directions", () => {
    // Wrapped, but indistinguishable in shape from the unwrapped case below.
    // Leaving a stray pair of quotes beats slicing characters off a title.
    expect(stripSurroundingQuotes('"The "Great" Gatsby"')).toBe(
      '"The "Great" Gatsby"',
    );
    expect(stripSurroundingQuotes('"Hello" and "Goodbye"')).toBe(
      '"Hello" and "Goodbye"',
    );
  });

  test("mismatched outer quotes are not a wrapper", () => {
    expect(stripSurroundingQuotes(`"Mixed'`)).toBe(`"Mixed'`);
  });

  test("a lone quote character is left alone", () => {
    // startsWith and endsWith are both true for a one-character string, and
    // substring(1, 0) silently returned the original rather than "".
    expect(stripSurroundingQuotes('"')).toBe('"');
    expect(stripSurroundingQuotes("'")).toBe("'");
  });

  test("an unquoted title is returned trimmed", () => {
    expect(stripSurroundingQuotes("  Plain Title  ")).toBe("Plain Title");
  });

  test("empty and whitespace input", () => {
    expect(stripSurroundingQuotes("")).toBe("");
    expect(stripSurroundingQuotes("   ")).toBe("");
  });

  test('unwraps to an empty string for ""', () => {
    expect(stripSurroundingQuotes('""')).toBe("");
  });
});

// A disabled field is never written, and whatever the note already holds for
// it is left exactly as it is — not deleted, not overwritten (#305).
describe("disabled fields are not written (#305)", () => {
  beforeEach(() => {
    mockCreate.mockClear();
  });

  test("description disabled: the existing description is untouched", async () => {
    mockCreate.mockResolvedValueOnce(
      toolUseResponse({ description: "new", title: "T" }),
    );
    const { app, fm } = makeApp({ frontmatter: { description: "keep" } });

    await generateMetadataForFile(
      app,
      makeFile() as never,
      makeSettings({ enableDescription: false }),
    );

    expect(fm.description).toBe("keep");
    expect(fm.title).toBe("T");
  });

  test("a missing disabled field does not make a note worth a call", async () => {
    const { app } = makeApp({
      frontmatter: { title: "t" },
    });

    const result = await generateMetadataForFile(
      app,
      makeFile() as never,
      makeSettings({ ...PRESERVE_ALL, enableDescription: false }),
    );

    expect(result).toMatchObject({
      kind: "skipped",
      reason: "already_populated",
    });
    expect(mockCreate).not.toHaveBeenCalled();
  });

  test("both disabled: no API call and nothing written", async () => {
    const { app, writes } = makeApp({});

    const result = await generateMetadataForFile(
      app,
      makeFile() as never,
      makeSettings({
        enableDescription: false,
        enableTitle: false,
      }),
    );

    expect(result.kind).toBe("skipped");
    expect(mockCreate).not.toHaveBeenCalled();
    expect(writes()).toBe(0);
  });
});

// Tag generation is gone (#310). A note's existing tags are neither read into
// the request nor written, whatever the model volunteers.
describe("a note's tags are left alone (#310)", () => {
  beforeEach(() => {
    mockCreate.mockClear();
  });

  test("existing tags survive a run, even if the model volunteers some", async () => {
    mockCreate.mockResolvedValueOnce(
      toolUseResponse({ tags: ["new"], description: "desc", title: "T" }),
    );
    const { app, fm } = makeApp({
      frontmatter: { tags: ["old"] },
      content: "body text",
    });

    const result = await generateMetadataForFile(
      app,
      makeFile() as never,
      makeSettings(),
    );

    expect(result.kind).toBe("changed");
    expect(fm.tags).toEqual(["old"]);
    expect(fm.description).toBe("desc");
    const body = mockCreate.mock.calls[0]?.[0] as {
      messages: { content: string }[];
    };
    expect(body.messages[0]?.content).not.toContain("old");
  });

  test("a note without tags does not gain them", async () => {
    mockCreate.mockResolvedValueOnce(
      toolUseResponse({ tags: ["new"], description: "desc", title: "T" }),
    );
    const { app, fm } = makeApp({});

    await generateMetadataForFile(app, makeFile() as never, makeSettings());

    expect("tags" in fm).toBe(false);
  });
});

// kind must name a value (#322). An answer off its list, or none, still lets
// the other fields from that billed call be written, and the run reports kind
// with a typed error — but only when kind would have been written at all.
describe("a kind the model cannot name (#322)", () => {
  beforeEach(() => {
    mockCreate.mockClear();
  });

  const KIND_ON = { enableKind: true } as const;

  test("an off-list kind writes the rest and reports kind", async () => {
    mockCreate.mockResolvedValueOnce(
      toolUseResponse({ description: "D", title: "T", kind: "essay" }),
    );
    const { app, fm } = makeApp({});

    const result = await generateMetadataForFile(
      app,
      makeFile() as never,
      makeSettings(KIND_ON),
    );

    expect(fm.description).toBe("D");
    expect(fm.title).toBe("T");
    expect(fm.kind).toBeUndefined();
    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.error).toBeInstanceOf(IncompleteRunError);
      expect(result.error).toMatchObject({
        unanswered: ["kind"],
        written: true,
      });
      expect(result.reason).toContain("other fields were written");
    }
  });

  test("a listed kind is written like any field", async () => {
    mockCreate.mockResolvedValueOnce(
      toolUseResponse({ description: "D", title: "T", kind: "reference" }),
    );
    const { app, fm } = makeApp({});

    const result = await generateMetadataForFile(
      app,
      makeFile() as never,
      makeSettings(KIND_ON),
    );

    expect(result.kind).toBe("changed");
    expect(fm.kind).toBe("reference");
  });

  test("a preserved, populated kind is not reported when the answer is off-list", async () => {
    mockCreate.mockResolvedValueOnce(
      toolUseResponse({ description: "D", title: "T", kind: "" }),
    );
    const { app, fm } = makeApp({ frontmatter: { kind: "log" } });

    const result = await generateMetadataForFile(
      app,
      makeFile() as never,
      makeSettings(KIND_ON),
    );

    expect(result.kind).toBe("changed");
    expect(fm.kind).toBe("log");
  });

  test("when only kind would write, an off-list answer is an error, not nothing_written", async () => {
    mockCreate.mockResolvedValueOnce(
      toolUseResponse({ description: "D", title: "T", kind: "essay" }),
    );
    const { app, writes } = makeApp({
      frontmatter: { description: "d", title: "t" },
    });

    const result = await generateMetadataForFile(
      app,
      makeFile() as never,
      makeSettings({ ...KIND_ON, ...PRESERVE_ALL }),
    );

    expect(writes()).toBe(0);
    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.error).toBeInstanceOf(IncompleteRunError);
      expect(result.error).toMatchObject({
        unanswered: ["kind"],
        written: false,
      });
      expect(result.reason).not.toContain("other fields were written");
    }
  });

  test("a dry run previews the rest and lists kind as unanswered", async () => {
    mockCreate.mockResolvedValueOnce(
      toolUseResponse({ description: "D", title: "T", kind: "essay" }),
    );
    const { app, writes } = makeApp({});

    const result = await generateMetadataForFile(
      app,
      makeFile() as never,
      makeSettings(KIND_ON),
      { dryRun: true },
    );

    expect(writes()).toBe(0);
    expect(result).toMatchObject({
      kind: "preview",
      proposed: { description: "D", title: "T" },
      unanswered: ["kind"],
    });
  });

  test("regenerate never replaces a kind that is off the list", async () => {
    mockCreate.mockResolvedValueOnce(
      toolUseResponse({ description: "D", title: "T", kind: "log" }),
    );
    const { app, fm } = makeApp({ frontmatter: { kind: "journal" } });

    const result = await generateMetadataForFile(
      app,
      makeFile() as never,
      makeSettings({ ...KIND_ON, kindPolicy: "regenerate" }),
    );

    expect(result.kind).toBe("changed");
    expect(fm.kind).toBe("journal");
  });

  test("regenerate replaces a listed kind", async () => {
    mockCreate.mockResolvedValueOnce(
      toolUseResponse({ description: "D", title: "T", kind: "log" }),
    );
    const { app, fm } = makeApp({ frontmatter: { kind: "reference" } });

    await generateMetadataForFile(
      app,
      makeFile() as never,
      makeSettings({ ...KIND_ON, kindPolicy: "regenerate" }),
    );

    expect(fm.kind).toBe("log");
  });

  test("a kind set during the call is not reported as unanswered", async () => {
    const { app, fm } = makeApp({ snapshotCache: true });
    mockCreate.mockImplementationOnce(async () => {
      fm.kind = "writing";
      return toolUseResponse({ description: "D", title: "T", kind: "" });
    });

    const result = await generateMetadataForFile(
      app,
      makeFile() as never,
      makeSettings(KIND_ON),
    );

    expect(result.kind).toBe("changed");
    expect(fm.kind).toBe("writing");
  });

  test("a write failure still mentions the unanswered kind", async () => {
    mockCreate.mockResolvedValueOnce(
      toolUseResponse({ description: "D", title: "T", kind: "essay" }),
    );
    const { app } = makeApp({ failWrites: 1 });

    const result = await generateMetadataForFile(
      app,
      makeFile() as never,
      makeSettings(KIND_ON),
    );

    expect(result.kind).toBe("error");
    if (result.kind === "error") {
      expect(result.error).toBeInstanceOf(IncompleteRunError);
      expect(result.error).toMatchObject({ unanswered: ["kind"] });
      expect(result.reason).toContain("failed to write frontmatter");
      expect(result.reason).toContain("no listed value for kind");
    }
  });

  test("an eyebrow answering none is still not an error", async () => {
    mockCreate.mockResolvedValueOnce(
      toolUseResponse({ description: "D", title: "T", eyebrow: "" }),
    );
    const { app } = makeApp({});

    const result = await generateMetadataForFile(
      app,
      makeFile() as never,
      makeSettings({ enableEyebrow: true }),
    );

    expect(result.kind).toBe("changed");
  });
});

// #329: with debug logging on, the completed-request record carries the
// billed token counts, the only measured cost a run leaves behind.
describe("token usage in the debug log (#329)", () => {
  test("claude_request_completed carries input and output tokens", async () => {
    mockCreate.mockResolvedValueOnce({
      ...toolUseResponse({ description: "D", title: "T" }),
      usage: { input_tokens: 900, output_tokens: 40 },
    });
    const { app } = makeApp({});
    const logged: unknown[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => {
      logged.push(args[1]);
    };
    try {
      await generateMetadataForFile(
        app,
        makeFile() as never,
        makeSettings({ debugLogging: true }),
      );
    } finally {
      console.log = original;
    }

    expect(logged).toContainEqual(
      expect.objectContaining({
        event: "claude_request_completed",
        inputTokens: 900,
        outputTokens: 40,
      }),
    );
  });
});
