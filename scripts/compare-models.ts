// Dev tool: sends notes to the live Anthropic API once per model and prints
// each model's metadata side by side, for scoring by eye (#332). Not part of
// `bun test` — it costs money, hits the network, and has nothing
// deterministic to assert. Run with:
//
//   ANTHROPIC_API_KEY=sk-... bun run compare-models \
//     [--models a,b] [--settings data.json] [--fields a,b] [--effort low]
//     [note.md ...]
//
// Note paths are given at run time and nothing about them is committed: this
// repo is public. With no paths, a built-in sample note is used.
//
// --models takes any model IDs, so one can be measured before the plugin
// offers it; the default is every model in the settings dropdown.
// --settings reads a plugin data.json through migrateSettings, as the plugin
// would, so the run uses your prompts, values and truncation; the default is
// DEFAULT_SETTINGS. --fields switches on exactly the named fields, over
// whichever settings are in use. --effort sends that effort level to every
// model, in place of each family's own (#342); without it each model sends
// what the plugin would.
//
// Each note goes through prepareContent and contentLimit and is wrapped in a
// per-request tag, so the model sees what the plugin would send, an empty
// body included. Where kind is asked for and the note already has one, the
// answer is scored against it (#322); the model never sees the note's
// frontmatter, so it cannot copy the answer.

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  ClaudeApiError,
  callClaudeForMetadata,
  EFFORT_LEVELS,
  effortFor,
  isEffort,
} from "../src/adapters/claude";
import { stripFrontMatter } from "../src/content/frontmatter";
import { contentLimit, prepareContent } from "../src/content/getContent";
import { newRequestId } from "../src/logger";
import { buildPrompt } from "../src/prompt";
import {
  DEFAULT_SETTINGS,
  enabledFields,
  FIELD_ENABLE_KEY,
  METADATA_FIELDS,
  type MetadataToolSettings,
  MODEL_OPTION_LABELS,
} from "../src/settings";
import { migrateSettings } from "../src/settingsMigrate";

const SAMPLE_CONTENT = `# Composting for apartment dwellers

Most guides assume a backyard, but you can compost effectively in 500
square feet. A small worm bin (vermicomposting) handles food scraps
without odor if you keep the bedding moist and avoid citrus and meat.

Red wigglers (Eisenia fetida) are the standard worm for this — they
tolerate handling and reproduce quickly in a contained bin. A
plastic tote with drilled air holes works as well as a purchased
bin. Harvest the finished castings every two to three months and use
them to top-dress houseplants or a balcony container garden.

The main failure mode is overfeeding: rotting scraps outpace what the
worms can process and the bin turns anaerobic and smells. Start with
small amounts and increase gradually as the worm population grows.`;

interface Note {
  label: string;
  raw: string;
}

interface ModelStats {
  durations: number[];
  inputTokens: number[];
  outputTokens: number[];
  errors: number;
  kindScored: number;
  kindAgreed: number;
  kindUnanswered: number;
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function median(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const hi = sorted[mid] ?? 0;
  return sorted.length % 2 === 0 ? ((sorted[mid - 1] ?? 0) + hi) / 2 : hi;
}

function list(value: string): string[] {
  return value
    .split(",")
    .map((v) => v.trim())
    .filter((v) => v.length > 0);
}

// The note's own frontmatter, for scoring only: what stripFrontMatter cut off,
// less its fences. Never sent to the model.
function frontMatterOf(raw: string): Record<string, unknown> {
  const head = raw.slice(0, raw.length - stripFrontMatter(raw).length);
  if (head.length === 0) return {};
  // head is the opening fence, the YAML, the closing fence and its newline.
  const lines = head.replace(/\r?\n$/, "").split(/\r?\n/);
  const yaml = lines.slice(1, -1).join("\n");
  try {
    const parsed: unknown = Bun.YAML.parse(yaml);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function loadSettings(path: string | undefined): MetadataToolSettings {
  if (path === undefined) return DEFAULT_SETTINGS;
  let loaded: unknown;
  try {
    loaded = JSON.parse(readFileSync(path, "utf-8"));
  } catch (error) {
    fail(
      `cannot read settings ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const result = migrateSettings(loaded);
  if (result.kind === "ok") return result.settings;
  return fail(
    result.kind === "future"
      ? `settings ${path} are schema ${result.loadedSchemaVersion}, newer than this checkout`
      : `settings ${path} hold no settings object`,
  );
}

function withFields(
  settings: MetadataToolSettings,
  names: string[],
): MetadataToolSettings {
  const unknown = names.filter(
    (n) => !(METADATA_FIELDS as readonly string[]).includes(n),
  );
  if (unknown.length > 0) {
    fail(
      `--fields: no field ${unknown.join(", ")}; fields are ${METADATA_FIELDS.join(", ")}`,
    );
  }
  if (names.length === 0) fail("--fields names no field");
  const out = { ...settings };
  for (const field of METADATA_FIELDS) {
    out[FIELD_ENABLE_KEY[field]] = names.includes(field);
  }
  return out;
}

async function main() {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey)
    fail("ANTHROPIC_API_KEY not set — see scripts/compare-models.ts");

  const { values, positionals } = parseArgs({
    options: {
      models: { type: "string" },
      settings: { type: "string" },
      fields: { type: "string" },
      effort: { type: "string" },
    },
    allowPositionals: true,
  });
  const models =
    values.models === undefined
      ? Object.keys(MODEL_OPTION_LABELS)
      : list(values.models);
  if (models.length === 0) fail("--models names no model");
  const effort = values.effort;
  if (effort !== undefined && !isEffort(effort)) {
    fail(`--effort: ${effort} is not one of ${EFFORT_LEVELS.join(", ")}`);
  }

  let base = loadSettings(values.settings);
  if (values.fields !== undefined) base = withFields(base, list(values.fields));
  const fields = enabledFields(base);
  if (fields.size === 0) fail("every field is off in these settings");

  // Every path is read before the first billed call, so a typo costs nothing.
  const notes: Note[] = [];
  for (const p of positionals) {
    try {
      notes.push({ label: p, raw: readFileSync(p, "utf-8") });
    } catch (error) {
      fail(
        `cannot read ${p}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (notes.length === 0) {
    notes.push({ label: "the built-in sample note", raw: SAMPLE_CONTENT });
  }

  console.log(
    `Comparing ${models.length} models on ${notes.length} note(s): ${models.join(", ")}`,
  );
  console.log(`Fields: ${[...fields].join(", ")}`);
  console.log(`Effort: ${effort ?? "each model's own"}\n`);

  const stats = new Map<string, ModelStats>(
    models.map((m) => [
      m,
      {
        durations: [],
        inputTokens: [],
        outputTokens: [],
        errors: 0,
        kindScored: 0,
        kindAgreed: 0,
        kindUnanswered: 0,
      },
    ]),
  );

  // Notes outer, models inner: interleaved, so a slow minute on the API
  // lands on every model rather than on whichever ran then.
  for (const note of notes) {
    console.log(`# ${note.label}`);
    const content = prepareContent(
      note.raw,
      contentLimit(base),
      base.truncateMethod,
    );
    const existingKind = frontMatterOf(note.raw)[base.kindFieldName];
    const scoreKind = fields.has("kind") && typeof existingKind === "string";
    if (scoreKind) console.log(`  note's kind: ${existingKind}`);

    for (const model of models) {
      const s = stats.get(model);
      if (!s) continue;
      const settings = {
        ...base,
        anthropicApiKey: apiKey,
        anthropicModel: model,
      };
      const { system, userMessage } = buildPrompt(
        content,
        settings,
        `article-${newRequestId()}`,
      );

      console.log(`## ${model}`);
      const startedAt = Date.now();
      try {
        const metadata = await callClaudeForMetadata(
          system,
          userMessage,
          settings,
          {
            onUsage: (u) => {
              s.inputTokens.push(u.inputTokens);
              s.outputTokens.push(u.outputTokens);
            },
            effort,
          },
        );
        const durationMs = Date.now() - startedAt;
        s.durations.push(durationMs);
        for (const field of METADATA_FIELDS) {
          if (!fields.has(field)) continue;
          console.log(`  ${field.padEnd(12)} ${metadata[field] ?? "(none)"}`);
        }
        if (scoreKind) {
          s.kindScored++;
          if (metadata.kind === undefined) s.kindUnanswered++;
          const agreed = metadata.kind === existingKind;
          if (agreed) s.kindAgreed++;
          console.log(`  kind vs note ${agreed ? "agrees" : "DIFFERS"}`);
        }
        console.log(`  (${durationMs}ms)\n`);
      } catch (error) {
        const durationMs = Date.now() - startedAt;
        s.errors++;
        const message =
          error instanceof ClaudeApiError
            ? `[${error.kind}] ${error.message}`
            : error instanceof Error
              ? error.message
              : String(error);
        console.log(`  ERROR: ${message} (${durationMs}ms)\n`);
      }
    }
  }

  const fmt = (n: number | undefined, unit = "") =>
    n === undefined ? "n/a" : `${Math.round(n)}${unit}`;
  console.log("# Summary (successful calls)");
  for (const model of models) {
    const s = stats.get(model);
    if (!s) continue;
    const parts = [
      `effort ${effortFor(model, effort) ?? "model default"}`,
      `${s.durations.length} ok`,
      `${s.errors} errors`,
      `median ${fmt(median(s.durations), "ms")}`,
      `median tokens in ${fmt(median(s.inputTokens))} / out ${fmt(median(s.outputTokens))}`,
    ];
    if (s.kindScored > 0) {
      parts.push(
        `kind agrees ${s.kindAgreed}/${s.kindScored} (${s.kindUnanswered} unanswered)`,
      );
    }
    console.log(`  ${model}: ${parts.join(", ")}`);
  }
}

await main();
