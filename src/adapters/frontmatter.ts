import type { App, TFile } from "obsidian";
import { isEmptyValue } from "../emptyValue";

export async function updateFrontMatter(
  app: App,
  file: TFile,
  key: string,
  value: string,
  method: "update" | "update_if_empty",
): Promise<boolean> {
  let changed = false;
  await app.fileManager.processFrontMatter(file, (frontmatter) => {
    // `frontmatter` here is the live value at write time, not the caller's
    // pre-call snapshot. Under the `preserve` policy the generation request
    // can take up to a minute, during which the user may type into the very
    // field we are about to fill — re-checking here is what keeps that edit
    // from being overwritten.
    if (method === "update_if_empty" && !isEmptyValue(frontmatter[key])) {
      return;
    }
    changed = frontmatter[key] !== value;
    frontmatter[key] = value;
  });
  return changed;
}
