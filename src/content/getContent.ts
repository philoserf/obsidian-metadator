import type { App, TFile } from "obsidian";
import { stripFrontMatter } from "./frontmatter";
import { type Token, tokenize } from "./tokens";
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

// One strategy per method. Keyed by TruncateMethod, so a method added to the
// union without a strategy here fails the typecheck instead of sending the
// note untruncated (#360).
const TRUNCATE: Record<
  TruncateMethod,
  (source: string, tokens: Token[], limit: number) => string
> = {
  head_only: truncateHeadOnly,
  head_tail: truncateHeadTail,
  heading: truncateHeading,
};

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
  const contentStr = stripFrontMatter(raw);

  if (contentStr.trim().length === 0) {
    return "";
  }

  if (limit <= 0) {
    return contentStr;
  }

  const tokens = tokenize(contentStr);
  return tokens.length > limit
    ? TRUNCATE[method](contentStr, tokens, limit)
    : contentStr;
}
