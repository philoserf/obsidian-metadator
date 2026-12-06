import type { App, TFile } from "obsidian";
import { stripFrontMatter } from "./frontmatter";
import { tokenize } from "./tokens";
import {
  type TruncateMethod,
  truncateHeading,
  truncateHeadOnly,
  truncateHeadTail,
} from "./truncate";

// truncateContent: false is a limit of "no limit", which is what -1 means to
// prepareContent, so the toggle is one argument, not two spellings of the call.
// Shared by the plugin and scripts/compare-models.ts.
// Structural, not Pick<MetadataToolSettings>: content/ never imports settings.
export function contentLimit(settings: {
  truncateContent: boolean;
  contentTokenLimit: number;
}): number {
  return settings.truncateContent ? settings.contentTokenLimit : -1;
}

export async function getContent(
  app: App,
  file: TFile,
  // Not defaulted: a default here is a second copy of
  // DEFAULT_SETTINGS.contentTokenLimit that nothing keeps in sync (#165).
  limit: number,
  method: TruncateMethod,
): Promise<string> {
  // cachedRead, not read: this is pure extraction — the string is tokenized,
  // truncated and embedded in a prompt, and nothing derives a write from it
  // (frontmatter writes go through processFrontMatter, which reads its own
  // copy). Obsidian reserves read() for the read side of a modification.
  const raw = await app.vault.cachedRead(file);
  return prepareContent(raw, limit, method);
}

// The pure half of getContent: what the model is sent, given the file's text.
// Separate so scripts/compare-models.ts sends exactly what the plugin sends
// without an App to read through.
export function prepareContent(
  raw: string,
  limit: number,
  method: TruncateMethod,
): string {
  // Stripped before the empty check, so a note that is nothing but frontmatter
  // returns "" rather than a "Body:" section full of YAML.
  let contentStr = stripFrontMatter(raw);

  if (contentStr.trim().length === 0) {
    return "";
  }

  if (limit <= 0) {
    return contentStr;
  }

  const tokens = tokenize(contentStr);

  if (tokens.length > limit) {
    if (method === "head_tail") {
      contentStr = truncateHeadTail(contentStr, tokens, limit);
    } else if (method === "head_only") {
      contentStr = truncateHeadOnly(contentStr, tokens, limit);
    } else if (method === "heading") {
      contentStr = truncateHeading(contentStr, tokens, limit);
    }
  }

  return contentStr;
}
