import { describe, expect, test } from "bun:test";
import type { App, TFile } from "obsidian";
import { contentLimit, getContent, prepareContent } from "./getContent";

describe("getContent", () => {
  function makeVaultApp(content: string) {
    return {
      vault: { read: async () => content, cachedRead: async () => content },
    } as unknown as App;
  }

  // `method` is supplied but inert in both: getContent returns on limit <= 0
  // before it ever consults it.
  test("returns full content when limit is 0", async () => {
    const content = "Hello world, this is some content.";
    const app = makeVaultApp(content);
    const result = await getContent(app, {} as TFile, 0, "head_only");
    expect(result).toBe(content);
  });

  test("returns full content when limit is negative", async () => {
    const content = "Hello world, this is some content.";
    const app = makeVaultApp(content);
    const result = await getContent(app, {} as TFile, -1, "head_only");
    expect(result).toBe(content);
  });
});

describe("getContent frontmatter handling", () => {
  function appWith(content: string) {
    return {
      vault: { read: async () => content, cachedRead: async () => content },
    } as unknown as Parameters<typeof getContent>[0];
  }

  test("frontmatter does not spend the token budget", async () => {
    const frontmatter = `---\naliases: [${Array.from({ length: 60 }, (_, i) => `t${i}`).join(", ")}]\n---\n`;
    const body = "The article body that should survive truncation.";
    const result = await getContent(
      appWith(frontmatter + body),
      {} as never,
      20,
      "head_only",
    );
    expect(result).toContain("article body");
    expect(result).not.toContain("t59");
  });

  test("a frontmatter-only note yields nothing, not a YAML Body section", async () => {
    const result = await getContent(
      appWith("---\ntitle: Test\naliases: []\n---\n"),
      {} as never,
      1000,
      "heading",
    );
    expect(result).toBe("");
  });
});

// What scripts/compare-models.ts calls on a file it read from disk: the same
// stripping and truncation the plugin applies, with no App in sight.
describe("prepareContent", () => {
  test("strips frontmatter, then truncates the body to the limit", () => {
    const raw = "---\nkind: reference\n---\none two three four five six";
    expect(prepareContent(raw, 3, "head_only")).toBe("one two three...");
  });

  // One case per method, each with an output only its own strategy produces,
  // so a swapped entry in the dispatch table fails here (#360).
  test("head_tail keeps the start and the end around an ellipsis", () => {
    const raw = "one two three four five six seven eight nine ten";
    expect(prepareContent(raw, 5, "head_tail")).toBe(
      "one two three four\n...\nten",
    );
  });

  test("heading sends an outline, then as much body as fits", () => {
    const raw =
      "# Alpha\nFirst section text.\n\n# Beta\nSecond section text with several more words in it.\n\nA closing paragraph that only the body would carry.";
    expect(prepareContent(raw, 25, "heading")).toBe(
      "Outline: \n# Alpha\nFirst section text.\n# Beta\nSecond section text with several more words in it.\n\nBody: \nA closing paragraph...",
    );
  });
});

// The one place truncateContent becomes a limit, shared by the plugin and
// scripts/compare-models.ts so the two cannot send different text.
describe("contentLimit", () => {
  test("is the configured limit when truncation is on", () => {
    expect(contentLimit({ truncateContent: true, contentTokenLimit: 42 })).toBe(
      42,
    );
  });

  test("is no limit when truncation is off", () => {
    expect(
      contentLimit({ truncateContent: false, contentTokenLimit: 42 }),
    ).toBeLessThanOrEqual(0);
  });
});
