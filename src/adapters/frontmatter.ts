import type { App, TFile } from "obsidian";

// Writes `value` to `key` only if `accepts` agrees, asked of the live
// frontmatter inside processFrontMatter, not of the caller's pre-call
// snapshot. A request can run for a minute, during which the user may type
// into the very field about to be written; and the metadata cache, which the
// caller planned from, lags the editor. Asking at write time is what keeps
// that edit (#178, #393). Returns whether the note's value changed.
export async function updateFrontMatter(
  app: App,
  file: TFile,
  key: string,
  value: string,
  accepts: (live: Record<string, unknown>) => boolean,
): Promise<boolean> {
  let changed = false;
  await app.fileManager.processFrontMatter(file, (frontmatter) => {
    if (!accepts(frontmatter)) return;
    changed = frontmatter[key] !== value;
    frontmatter[key] = value;
  });
  return changed;
}
