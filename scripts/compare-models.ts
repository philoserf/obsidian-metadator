// Dev tool: sends notes to the live Anthropic API once per model and prints
// each model's metadata side by side, for scoring by eye (#332). Not part of
// `bun test` — it costs money, hits the network, and has nothing
// deterministic to assert. Run with:
//
//   ANTHROPIC_API_KEY=sk-... bun run compare-models [--models a,b] [note.md ...]
//
// Note paths are given at run time and nothing about them is committed: this
// repo is public. With no paths, a built-in sample note is used. --models
// takes any model IDs, so one can be measured before the plugin offers it;
// the default is every model in the settings dropdown. Each note goes through
// prepareContent and contentLimit and is wrapped in a per-request tag, so the
// model sees what the plugin would send under the default settings, an empty
// body included.

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { ClaudeApiError, callClaudeForMetadata } from "../src/adapters/claude";
import { contentLimit, prepareContent } from "../src/content/getContent";
import { newRequestId } from "../src/logger";
import { buildPrompt } from "../src/prompt";
import {
  DEFAULT_SETTINGS,
  enabledFields,
  METADATA_FIELDS,
  MODEL_OPTION_LABELS,
} from "../src/settings";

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

function median(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const hi = sorted[mid] ?? 0;
  return sorted.length % 2 === 0 ? ((sorted[mid - 1] ?? 0) + hi) / 2 : hi;
}

async function main() {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.error("ANTHROPIC_API_KEY not set — see scripts/compare-models.ts");
    process.exit(1);
  }

  const { values, positionals } = parseArgs({
    options: { models: { type: "string" } },
    allowPositionals: true,
  });
  const models =
    values.models === undefined
      ? Object.keys(MODEL_OPTION_LABELS)
      : values.models
          .split(",")
          .map((m) => m.trim())
          .filter((m) => m.length > 0);
  if (models.length === 0) {
    console.error("--models names no model");
    process.exit(1);
  }

  // Every path is read before the first billed call, so a typo costs nothing.
  const notes: Note[] = [];
  for (const p of positionals) {
    try {
      notes.push({ label: p, raw: readFileSync(p, "utf-8") });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`cannot read ${p}: ${message}`);
      process.exit(1);
    }
  }
  if (notes.length === 0) {
    notes.push({ label: "the built-in sample note", raw: SAMPLE_CONTENT });
  }

  console.log(
    `Comparing ${models.length} models on ${notes.length} note(s): ${models.join(", ")}\n`,
  );

  const durations = new Map<string, number[]>(models.map((m) => [m, []]));
  const errors = new Map<string, number>(models.map((m) => [m, 0]));

  // Notes outer, models inner: interleaved, so a slow minute on the API
  // lands on every model rather than on whichever ran then.
  for (const note of notes) {
    console.log(`# ${note.label}`);
    const content = prepareContent(
      note.raw,
      contentLimit(DEFAULT_SETTINGS),
      DEFAULT_SETTINGS.truncateMethod,
    );

    for (const model of models) {
      const settings = {
        ...DEFAULT_SETTINGS,
        anthropicApiKey: apiKey,
        anthropicModel: model,
      };
      const { system, userMessage } = buildPrompt(
        content,
        settings,
        `article-${newRequestId()}`,
      );
      const fields = enabledFields(settings);

      console.log(`## ${model}`);
      const startedAt = Date.now();
      try {
        const metadata = await callClaudeForMetadata(
          system,
          userMessage,
          settings,
        );
        const durationMs = Date.now() - startedAt;
        durations.get(model)?.push(durationMs);
        for (const field of METADATA_FIELDS) {
          if (!fields.has(field)) continue;
          console.log(`  ${field.padEnd(12)} ${metadata[field] ?? "(none)"}`);
        }
        console.log(`  (${durationMs}ms)\n`);
      } catch (error) {
        const durationMs = Date.now() - startedAt;
        errors.set(model, (errors.get(model) ?? 0) + 1);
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

  console.log("# Summary (successful calls)");
  for (const model of models) {
    const times = durations.get(model) ?? [];
    const med = median(times);
    console.log(
      `  ${model}: ${times.length} ok, ${errors.get(model) ?? 0} errors, median ${med === undefined ? "n/a" : `${Math.round(med)}ms`}`,
    );
  }
}

await main();
