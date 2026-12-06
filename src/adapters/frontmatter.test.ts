import { describe, expect, test } from "bun:test";
import type { App, TFile } from "obsidian";
import { isEmptyValue } from "../emptyValue";
import { updateFrontMatter } from "./frontmatter";

const always = () => true;
const ifEmpty = (live: Record<string, unknown>) =>
  isEmptyValue(live.description);

function makeApp(initial: Record<string, unknown> = {}): {
  app: App;
  fm: Record<string, unknown>;
} {
  const fm = { ...initial };
  const app = {
    fileManager: {
      processFrontMatter: async (
        _file: unknown,
        fn: (fm: Record<string, unknown>) => void,
      ) => {
        fn(fm);
      },
    },
  } as unknown as App;
  return { app, fm };
}

describe("updateFrontMatter", () => {
  test("always: overwrites an existing value", async () => {
    const { app, fm } = makeApp({ description: "old" });
    await updateFrontMatter(
      app,
      {} as TFile,
      "description",
      "new value",
      always,
    );
    expect(fm.description).toBe("new value");
  });

  test("always: returns false when value is unchanged", async () => {
    const { app } = makeApp({ description: "same" });
    const changed = await updateFrontMatter(
      app,
      {} as TFile,
      "description",
      "same",
      always,
    );
    expect(changed).toBe(false);
  });

  test("always: returns true when value differs", async () => {
    const { app } = makeApp({ description: "old" });
    const changed = await updateFrontMatter(
      app,
      {} as TFile,
      "description",
      "new",
      always,
    );
    expect(changed).toBe(true);
  });

  test("if empty: writes when the live value is empty", async () => {
    const { app, fm } = makeApp({ description: "" });
    const changed = await updateFrontMatter(
      app,
      {} as TFile,
      "description",
      "generated",
      ifEmpty,
    );
    expect(fm.description).toBe("generated");
    expect(changed).toBe(true);
  });

  test("if empty: writes when the field is absent", async () => {
    const { app, fm } = makeApp({});
    const changed = await updateFrontMatter(
      app,
      {} as TFile,
      "description",
      "generated",
      ifEmpty,
    );
    expect(fm.description).toBe("generated");
    expect(changed).toBe(true);
  });

  test("if empty: leaves a populated live value alone", async () => {
    const { app, fm } = makeApp({ description: "user text" });
    const changed = await updateFrontMatter(
      app,
      {} as TFile,
      "description",
      "generated",
      ifEmpty,
    );
    expect(fm.description).toBe("user text");
    expect(changed).toBe(false);
  });

  test("refuses when the predicate refuses, given the live frontmatter", async () => {
    const { app, fm } = makeApp({ kind: "journal" });
    let seen: unknown;
    const changed = await updateFrontMatter(
      app,
      {} as TFile,
      "kind",
      "note",
      (live) => {
        seen = live.kind;
        return false;
      },
    );
    expect(seen).toBe("journal");
    expect(fm.kind).toBe("journal");
    expect(changed).toBe(false);
  });

  test("if empty: treats a whitespace-only value as empty", async () => {
    const { app, fm } = makeApp({ description: "   " });
    await updateFrontMatter(
      app,
      {} as TFile,
      "description",
      "generated",
      ifEmpty,
    );
    expect(fm.description).toBe("generated");
  });
});
