import { beforeEach, describe, expect, mock, test } from "bun:test";
import type { App } from "obsidian";
import {
  DEFAULT_SETTINGS,
  type MetadataConfig,
  NO_FIELDS_ENABLED_MESSAGE,
} from "./settings";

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
    static APIUserAbortError = class extends APIError {};
  }
  return { default: Anthropic };
});

const { CliRuns, runCliGenerate, MAX_CLI_RUNS, readResult, startGenerate } =
  await import("./cli");
const { resetClientCache } = await import("./adapters/claude");

beforeEach(() => {
  resetClientCache();
  mockCreate.mockReset();
});

function toolUse(input: Record<string, unknown>) {
  return {
    content: [{ type: "tool_use", id: "tu_1", name: "submit_metadata", input }],
  };
}

function makeApp(opts: {
  frontmatter?: Record<string, unknown>;
  failWrites?: boolean;
  failReads?: boolean;
  extension?: string;
  path?: string;
}): App {
  const fm = { ...(opts.frontmatter ?? {}) };
  const file = {
    extension: opts.extension ?? "md",
    path: opts.path ?? "Inbox/X.md",
  };
  // JSON is valid YAML; the shared parseYaml double reads it back.
  const onDisk = () => `---\n${JSON.stringify(fm)}\n---\nbody`;
  return {
    metadataCache: { getFileCache: () => ({ frontmatter: fm }) },
    vault: {
      getFileByPath: (p: string) => (p === file.path ? file : null),
      cachedRead: async () => "body",
      read: async () => {
        if (opts.failReads) throw new Error("note was moved");
        return onDisk();
      },
    },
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

const run = async (app: App, s: MetadataConfig, params = {}) =>
  JSON.parse(
    JSON.stringify(
      await runCliGenerate(app, s, { path: "Inbox/X.md", ...params }),
    ),
  );

describe("metadator:generate", () => {
  test("writes the note and prints what it now holds", async () => {
    mockCreate.mockResolvedValueOnce(toolUse({ description: "d", title: "T" }));

    const out = await run(makeApp({}), settings({ enableTitle: true }));

    expect(out).toEqual({
      status: "changed",
      file: "Inbox/X.md",
      title: "T",
      description: "d",
    });
  });

  test("prints the note's values, not the model's, under preserve", async () => {
    mockCreate.mockResolvedValueOnce(toolUse({ description: "d", title: "T" }));

    const out = await run(
      makeApp({ frontmatter: { title: "Kept" } }),
      settings({ titlePolicy: "preserve" }),
    );

    expect(out.title).toBe("Kept");
    expect(out.description).toBe("d");
  });

  // Tag generation is gone (#310): a note's existing tags are neither
  // rewritten nor reported.
  test("leaves a note's tags alone and does not print them", async () => {
    mockCreate.mockResolvedValueOnce(toolUse({ description: "d", title: "T" }));
    const app = makeApp({ frontmatter: { tags: ["old"] } });

    const out = await run(app, settings());

    expect(out).not.toHaveProperty("tags");
    expect(await app.vault.read({} as never)).toContain('"tags":["old"]');
  });

  test("a missing key is a returned skip, not a throw", async () => {
    const out = await run(makeApp({}), settings({ anthropicApiKey: "" }));

    expect(out).toMatchObject({ status: "skipped", reason: "no_api_key" });
    expect(mockCreate).not.toHaveBeenCalled();
  });

  test("a failed write comes back as an error", async () => {
    mockCreate.mockResolvedValueOnce(toolUse({ description: "d", title: "T" }));

    const out = await run(makeApp({ failWrites: true }), settings());

    expect(out.status).toBe("error");
    expect(out.reason).toContain("failed to write frontmatter");
  });

  test("an API failure comes back as an error", async () => {
    mockCreate.mockRejectedValueOnce(new Error("boom"));

    const out = await run(makeApp({}), settings());

    expect(out.status).toBe("error");
  });

  test("an unknown path is an error, and nothing is called", async () => {
    const out = await run(makeApp({}), settings(), { path: "Nope.md" });

    expect(out).toEqual({
      status: "error",
      file: "Nope.md",
      reason: "no such file",
    });
    expect(mockCreate).not.toHaveBeenCalled();
  });

  test("a missing or bare path flag is an error", async () => {
    const app = makeApp({});
    for (const params of [{}, { path: "true" }]) {
      const out = await runCliGenerate(app, settings(), params);
      expect(out.status).toBe("error");
    }
  });

  test("a non-markdown file is skipped without reading it", async () => {
    const out = await run(makeApp({ extension: "pdf" }), settings());

    expect(out).toEqual({
      status: "skipped",
      file: "Inbox/X.md",
      reason: "not_markdown",
    });
  });
});

describe("metadator:generate with both fields disabled (#305)", () => {
  test("returns an error naming the settings and makes no API call", async () => {
    const out = await run(
      makeApp({}),
      settings({
        enableDescription: false,
        enableTitle: false,
      }),
    );

    expect(out).toEqual({ status: "error", reason: NO_FIELDS_ENABLED_MESSAGE });
    expect(mockCreate).not.toHaveBeenCalled();
  });
});

describe("metadator:generate dry-run", () => {
  const dryRun = { "dry-run": "true" };

  test("prints what would be written and writes nothing", async () => {
    mockCreate.mockResolvedValueOnce(toolUse({ description: "d", title: "T" }));
    const app = makeApp({});

    const out = await run(app, settings({ titlePolicy: "regenerate" }), dryRun);

    expect(out).toEqual({
      status: "preview",
      file: "Inbox/X.md",
      title: "T",
      description: "d",
    });
    expect(await app.vault.read({} as never)).toBe("---\n{}\n---\nbody");
  });

  test("leaves out a field that preserve would keep", async () => {
    mockCreate.mockResolvedValueOnce(toolUse({ description: "d", title: "T" }));

    const out = await run(
      makeApp({ frontmatter: { title: "Kept" } }),
      settings({ titlePolicy: "preserve" }),
      dryRun,
    );

    expect(out).toEqual({
      status: "preview",
      file: "Inbox/X.md",
      description: "d",
    });
  });

  test("names the fields whose answer the note already holds (#372)", async () => {
    mockCreate.mockResolvedValueOnce(toolUse({ description: "d", title: "T" }));

    const out = await run(
      makeApp({ frontmatter: { description: "d" } }),
      settings({ descriptionPolicy: "regenerate", titlePolicy: "regenerate" }),
      dryRun,
    );

    expect(out).toEqual({
      status: "preview",
      file: "Inbox/X.md",
      title: "T",
      unchanged: ["description"],
    });
  });

  test("names the fields the model left blank (#390)", async () => {
    mockCreate.mockResolvedValueOnce(toolUse({ description: "", title: "T" }));

    const out = await run(
      makeApp({ frontmatter: {} }),
      settings({ descriptionPolicy: "regenerate", titlePolicy: "regenerate" }),
      dryRun,
    );

    expect(out).toEqual({
      status: "preview",
      file: "Inbox/X.md",
      title: "T",
      missing: ["description"],
    });
  });

  test("skips like a real run, before any call", async () => {
    const out = await run(
      makeApp({ frontmatter: { title: "Kept", description: "Kept" } }),
      settings({ titlePolicy: "preserve", descriptionPolicy: "preserve" }),
      dryRun,
    );

    expect(out).toMatchObject({
      status: "skipped",
      reason: "already_populated",
    });
    expect(mockCreate).not.toHaveBeenCalled();
  });

  test("an API failure comes back as an error", async () => {
    mockCreate.mockRejectedValueOnce(new Error("boom"));

    const out = await run(makeApp({}), settings(), dryRun);

    expect(out.status).toBe("error");
  });
});

describe("metadator:generate with the eyebrow field (#308)", () => {
  const on = (o: Partial<MetadataConfig> = {}) =>
    settings({ enableEyebrow: true, ...o });

  test("writes a listed value", async () => {
    mockCreate.mockResolvedValueOnce(
      toolUse({ description: "d", title: "T", eyebrow: "Poem" }),
    );

    const out = await run(makeApp({}), on());

    expect(out).toMatchObject({ status: "changed", eyebrow: "Poem" });
  });

  test("writes nothing for an essay, and the other fields still land", async () => {
    mockCreate.mockResolvedValueOnce(
      toolUse({ description: "d", title: "T", eyebrow: "" }),
    );
    const app = makeApp({});

    const out = await run(app, on());

    expect(out).toEqual({
      status: "changed",
      file: "Inbox/X.md",
      title: "T",
      description: "d",
    });
    expect(await app.vault.read({} as never)).not.toContain("eyebrow");
  });

  test("never writes an off-list value", async () => {
    mockCreate.mockResolvedValueOnce(
      toolUse({ description: "d", title: "T", eyebrow: "Essay" }),
    );
    const app = makeApp({});

    await run(app, on());

    expect(await app.vault.read({} as never)).not.toContain("Essay");
  });

  test("keeps a hand-set value under preserve", async () => {
    mockCreate.mockResolvedValueOnce(
      toolUse({ description: "d", title: "T", eyebrow: "Poem" }),
    );

    const out = await run(
      makeApp({ frontmatter: { eyebrow: "Fiction" } }),
      on(),
    );

    expect(out.eyebrow).toBe("Fiction");
  });

  test("a dry run proposes it", async () => {
    mockCreate.mockResolvedValueOnce(
      toolUse({ description: "d", title: "T", eyebrow: "Quotation" }),
    );

    const out = await run(makeApp({}), on({ titlePolicy: "regenerate" }), {
      "dry-run": "true",
    });

    expect(out).toEqual({
      status: "preview",
      file: "Inbox/X.md",
      title: "T",
      description: "d",
      eyebrow: "Quotation",
    });
  });
});

// #322: kind must answer. When it does not, the other fields are written and
// the output says so, with what the note now holds.
describe("metadator:generate with the kind field (#322)", () => {
  const on = (o: Partial<MetadataConfig> = {}) =>
    settings({ enableKind: true, ...o });

  test("an unanswered kind is an error that still prints the written fields", async () => {
    mockCreate.mockResolvedValueOnce(
      toolUse({ description: "d", title: "T", kind: "essay" }),
    );

    const out = await run(makeApp({}), on());

    expect(out).toMatchObject({
      status: "error",
      file: "Inbox/X.md",
      description: "d",
      title: "T",
    });
    expect(out.reason).toContain("kind");
    expect(out).not.toHaveProperty("kind");
  });

  // The read-back is a courtesy; it must never cost the run's own error (#337).
  test("a failed read-back keeps the run's own reason, with no fields", async () => {
    mockCreate.mockResolvedValue(
      toolUse({ description: "d", title: "T", kind: "essay" }),
    );
    const expected = await run(makeApp({}), on());
    expect(expected.status).toBe("error");
    expect(expected.reason).toContain("kind");

    const out = await run(makeApp({ failReads: true }), on());

    expect(out).toEqual({
      status: "error",
      file: "Inbox/X.md",
      reason: expected.reason,
    });
  });

  test("a dry run previews the rest and lists kind as unanswered", async () => {
    mockCreate.mockResolvedValueOnce(
      toolUse({ description: "d", title: "T", kind: "essay" }),
    );

    const out = await run(makeApp({}), on(), { "dry-run": "true" });

    expect(out).toEqual({
      status: "preview",
      file: "Inbox/X.md",
      title: "T",
      description: "d",
      unanswered: ["kind"],
    });
  });
});

// #323: the Obsidian CLI stops waiting after ~10-20 ms, so generate starts
// the run and `metadator:result` reads it back.
describe("metadator:generate starts, metadator:result reads (#323)", () => {
  const start = (
    app: App,
    s: MetadataConfig,
    runs: InstanceType<typeof CliRuns>,
    params = {},
  ) =>
    JSON.parse(startGenerate(app, s, { path: "Inbox/X.md", ...params }, runs));
  const result = (runs: InstanceType<typeof CliRuns>, id: string) =>
    JSON.parse(readResult({ id }, runs));
  const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
  };

  test("answers started at once, before the API call resolves", async () => {
    let answer: (v: unknown) => void = () => {};
    mockCreate.mockReturnValueOnce(new Promise((r) => (answer = r)));
    const runs = new CliRuns();

    const started = start(makeApp({}), settings(), runs);

    expect(started).toMatchObject({ status: "started", file: "Inbox/X.md" });
    expect(started.id).toMatch(/^[0-9a-f]{8}$/);
    expect(result(runs, started.id)).toEqual({
      status: "running",
      id: started.id,
    });

    answer(toolUse({ description: "d", title: "T" }));
    await settle();

    expect(result(runs, started.id)).toEqual({
      status: "changed",
      file: "Inbox/X.md",
      title: "T",
      description: "d",
      id: started.id,
    });
  });

  test("two runs never share an id, even when the generator repeats (#376)", async () => {
    let answerA: (v: unknown) => void = () => {};
    mockCreate
      .mockReturnValueOnce(new Promise((r) => (answerA = r)))
      .mockResolvedValueOnce(toolUse({ description: "dY", title: "Y" }));
    const draws = ["aaaaaaaa", "aaaaaaaa", "bbbbbbbb"];
    const runs = new CliRuns(() => draws.shift() ?? "ffffffff");

    const a = start(makeApp({}), settings(), runs);
    const b = start(makeApp({ path: "Inbox/Y.md" }), settings(), runs, {
      path: "Inbox/Y.md",
    });
    expect(a.id).toBe("aaaaaaaa");
    expect(b.id).toBe("bbbbbbbb");

    await settle();
    // A is still running: B's finished result must not answer for it.
    expect(result(runs, a.id)).toEqual({ status: "running", id: a.id });
    expect(result(runs, b.id)).toMatchObject({
      status: "changed",
      file: "Inbox/Y.md",
      title: "Y",
      id: b.id,
    });
    answerA(toolUse({ description: "dX", title: "X" }));
    await settle();
    expect(result(runs, a.id)).toMatchObject({
      status: "changed",
      file: "Inbox/X.md",
      title: "X",
    });
  });

  test("a dry run's preview is read back the same way", async () => {
    mockCreate.mockResolvedValueOnce(toolUse({ description: "d", title: "T" }));
    const runs = new CliRuns();

    const { id } = start(
      makeApp({}),
      settings({ titlePolicy: "regenerate" }),
      runs,
      {
        "dry-run": "true",
      },
    );
    await settle();

    expect(result(runs, id)).toEqual({
      status: "preview",
      file: "Inbox/X.md",
      title: "T",
      description: "d",
      id,
    });
  });

  test("an API failure is read back as an error", async () => {
    mockCreate.mockRejectedValueOnce(new Error("boom"));
    const runs = new CliRuns();

    const { id } = start(makeApp({}), settings(), runs);
    await settle();

    expect(result(runs, id)).toMatchObject({ status: "error", id });
  });

  test("what needs no API call answers at once, with no run started", () => {
    const runs = new CliRuns();
    const app = makeApp({
      frontmatter: { title: "Kept", description: "Kept" },
    });

    expect(start(makeApp({}), settings(), runs, { path: "Nope.md" })).toEqual({
      status: "error",
      file: "Nope.md",
      reason: "no such file",
    });
    expect(
      start(makeApp({}), settings({ anthropicApiKey: "" }), runs),
    ).toMatchObject({ status: "skipped", reason: "no_api_key" });
    expect(
      start(app, settings({ descriptionPolicy: "preserve" }), runs),
    ).toEqual({
      status: "skipped",
      file: "Inbox/X.md",
      reason: "already_populated",
      title: "Kept",
      description: "Kept",
    });
    expect(
      start(
        makeApp({}),
        settings({ enableDescription: false, enableTitle: false }),
        runs,
      ),
    ).toEqual({ status: "error", reason: NO_FIELDS_ENABLED_MESSAGE });
    expect(mockCreate).not.toHaveBeenCalled();
  });

  test("an unknown or missing id is an error", () => {
    const runs = new CliRuns();
    expect(result(runs, "deadbeef")).toEqual({
      status: "error",
      reason: "no run deadbeef",
    });
    expect(JSON.parse(readResult({}, runs))).toEqual({
      status: "error",
      reason: "id=<run id> is required",
    });
  });

  test("keeps only the most recent runs", () => {
    const runs = new CliRuns();
    const never = new Promise<never>(() => {});
    const ids: string[] = [];
    for (let i = 0; i <= MAX_CLI_RUNS; i++) ids.push(runs.start(never));
    expect(runs.read(ids[0] ?? "")).toBeUndefined();
    expect(runs.read(ids[MAX_CLI_RUNS] ?? "")).toBe("running");
  });

  // A client still polling an evicted id must hear "no run", not another
  // note's result under it (#376).
  test("never issues an id twice in a session, even once it is evicted", () => {
    const draws = Array.from({ length: MAX_CLI_RUNS + 1 }, (_, i) => `run${i}`);
    draws.push("run0", "fresh");
    const runs = new CliRuns(() => draws.shift() ?? "spent");
    const never = new Promise<never>(() => {});
    for (let i = 0; i <= MAX_CLI_RUNS; i++) runs.start(never);
    expect(runs.read("run0")).toBeUndefined();

    expect(runs.start(never)).toBe("fresh");
    expect(runs.read("run0")).toBeUndefined();
  });
});
