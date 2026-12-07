import Anthropic from "@anthropic-ai/sdk";
import { errorMessage, isAbortError } from "../errors";
import {
  type ChoiceSettings,
  choiceValues,
  enabledFields,
  FIELDS,
  type FieldValues,
  METADATA_FIELDS,
  type MetadataConfig,
  type MetadataField,
  requiresChoice,
} from "../settings";

// About three times the slowest call measured, rounded up to the nearest 5 s,
// never under 20 s (#345): 40 calls on 20 real notes, slowest 6.1 s on the auto
// path, which thinks. With the SDK's retries a stalled call gives up in about
// a minute, not three. Re-derive it when a model or note sizes change.
const REQUEST_TIMEOUT_MS = 20_000;
// The SDK's own retries are the only ones: a rate limit, overload or dropped
// connection is retried up to twice, then surfaces to the user. Pinned rather
// than left to the SDK default so a change to it is deliberate.
export const SDK_MAX_RETRIES = 2;
const TOOL_NAME = "submit_metadata";

// Appended to the system prompt on the auto path, where nothing but the
// instruction makes the model call the tool.
const TOOL_CALL_INSTRUCTION = `Respond only by calling the ${TOOL_NAME} tool. Do not write a text reply.`;

// The SDK's own union, so the levels cannot drift from what the API accepts.
export type Effort = NonNullable<Anthropic.Messages.OutputConfig["effort"]>;

// The same levels at run time, for checking a value from outside (#342).
// Keyed by Effort, so the compiler names a level the SDK adds and this lacks,
// and rejects one it lists that the SDK does not have.
const EFFORT_LEVEL_SET: Record<Effort, true> = {
  low: true,
  medium: true,
  high: true,
  xhigh: true,
  max: true,
};

export const EFFORT_LEVELS = Object.keys(EFFORT_LEVEL_SET) as Effort[];

export function isEffort(value: string): value is Effort {
  return Object.hasOwn(EFFORT_LEVEL_SET, value);
}

// What the request sends for a family of models, declared in one place so a
// new model is one entry in MODEL_FAMILIES (#339). maxTokens is the output
// budget for the tool-use response, distinct from settings.contentTokenLimit,
// which bounds the input note content. An absent effort sends none, leaving
// the model's own default.
interface ModelFamily {
  toolChoice: "forced" | "auto";
  maxTokens: number;
  effort?: Effort;
}

// Every model not matched below: the tool call is forced, the stronger
// guarantee, within the 2048-token budget this path has always had. Effort
// "low" was chosen by measurement (#344, recorded on #339): on Claude Sonnet 5
// it kept quality, with median tokens and median latency unchanged, so it says
// what this path needs rather than saving anything measured. Not measured on
// the other forced models.
const FORCED_FAMILY: ModelFamily = {
  toolChoice: "forced",
  maxTokens: 2048,
  effort: "low",
};

// Models that reject a forced tool_choice ({type: "tool"}) with a 400. They
// get tool_choice "auto" plus TOOL_CALL_INSTRUCTION, and they think before
// answering: thinking tokens count against max_tokens and 2048 leaves too
// little room for the tool call to land, hence the larger budget. Effort is
// "low" because metadata extraction needs no deep reasoning, and less thinking
// leaves more of that budget for the tool call itself.
const AUTO_FAMILY: ModelFamily = {
  toolChoice: "auto",
  maxTokens: 8192,
  effort: "low",
};

// Forced, like FORCED_FAMILY, but sending no effort: the API rejects effort on
// Claude Haiku 4.5 and Claude Sonnet 4.5 with an error, and a saved
// claude-haiku-4-5 is still accepted (#341). Whether older models accept it is
// not documented here, so they are left to FORCED_FAMILY until one is seen
// failing.
const NO_EFFORT_FAMILY: ModelFamily = { toolChoice: "forced", maxTokens: 2048 };

// First match wins. The fable and mythos families match by prefix, so later
// releases are handled without a code change. Claude Opus 5.5 and Claude
// Sonnet 5.5 match by their version (dated snapshots of them included), not
// by family, because Claude Opus 5 and Claude Sonnet 5 still accept forcing
// (#341).
const MODEL_FAMILIES: ReadonlyArray<{ match: RegExp; family: ModelFamily }> = [
  { match: /^claude-(?:haiku|sonnet)-4-5/, family: NO_EFFORT_FAMILY },
  {
    match: /^claude-(?:fable-|mythos-|opus-5-5|sonnet-5-5)/,
    family: AUTO_FAMILY,
  },
];

function modelFamily(model: string): ModelFamily {
  return (
    MODEL_FAMILIES.find(({ match }) => match.test(model))?.family ??
    FORCED_FAMILY
  );
}

// The effort a call to this model sends: the override where one is given,
// else the family's, else none (the model's own default). One answer for the
// request and for compare-models' summary.
export function effortFor(
  model: string,
  override?: Effort,
): Effort | undefined {
  return override ?? modelFamily(model).effort;
}

export type ClaudeErrorKind =
  | "auth"
  | "rate_limit"
  | "overloaded"
  | "connection"
  | "api"
  | "unknown";

export class ClaudeApiError extends Error {
  readonly kind: ClaudeErrorKind;
  // The server replied: a status error, or an answer that failed to read.
  // What it said is news even when a cancel landed beside it, so the caller
  // reports it rather than the cancel (#401). Set where that is known. A
  // status error whose body read the cancel cut off is still a reply: the
  // status arrived, and its kind, not its message, picks the notice.
  responded = false;
  constructor(kind: ClaudeErrorKind, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.kind = kind;
    this.name = "ClaudeApiError";
  }
}

// `| undefined`: callers forward an optional signal, and absent and undefined
// both mean "not cancellable".
export interface CallClaudeOptions {
  signal?: AbortSignal | undefined;
  // Called with the billed token counts once a response arrives, before it is
  // validated: a response that fails validation was billed all the same.
  // Its own type, so the SDK's usage shape stays inside this module (#329).
  onUsage?: ((usage: TokenUsage) => void) | undefined;
  // Replaces the model family's effort. For compare-models, which measures
  // models at chosen efforts (#342); the plugin never sets it.
  effort?: Effort | undefined;
  // Called as the request is handed to the SDK: from then a cancel may
  // already be billed (#401).
  onStart?: (() => void) | undefined;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

interface JsonSchemaProperty {
  type: "string";
  description: string;
  enum?: string[];
}

// The answer a choice field gives when none of its values applies. In the
// enum beside the values, so "none" is a choice the model makes rather than a
// field it leaves out, and it cannot collide with a configured value.
export const NO_CHOICE = "";

// Only the enabled fields are declared, and every declared field is required.
// A disabled field is absent from both lists, so the model is never asked for
// it (#305). A choice field is an enum of its values, plus NO_CHOICE where
// the field allows none (#308, #322).
// Exported for tests.
export function buildToolSchema(
  fields: ReadonlySet<MetadataField>,
  settings: ChoiceSettings,
) {
  const properties: Record<string, JsonSchemaProperty> = {};
  const required: MetadataField[] = [];
  for (const field of METADATA_FIELDS) {
    if (!fields.has(field)) continue;
    const values = choiceValues(settings, field);
    properties[field] = {
      type: "string",
      description: FIELDS[field].schemaDescription,
      ...(values && {
        enum: requiresChoice(field) ? [...values] : [...values, NO_CHOICE],
      }),
    };
    required.push(field);
  }
  // `satisfies`, not a return annotation: the SDK types `properties` as
  // unknown, and the tests read the declared properties back.
  return {
    name: TOOL_NAME,
    description:
      "Submit the generated metadata for the article. This is the only way to return results: call it once, with every required field. Each value is written into the note's YAML frontmatter as given.",
    input_schema: {
      type: "object",
      properties,
      required,
    },
  } satisfies Anthropic.Tool;
}

function classifyError(error: unknown): ClaudeApiError {
  const classified = classifyKind(error);
  // A reply is what carries an HTTP status: every status error does, and a
  // connection failure, a status-less APIError or an unknown throw does not
  // (#401).
  classified.responded =
    error instanceof Error &&
    typeof (error as { status?: unknown }).status === "number";
  return classified;
}

function classifyKind(error: unknown): ClaudeApiError {
  if (error instanceof Anthropic.AuthenticationError) {
    return new ClaudeApiError("auth", error.message, error);
  }
  if (error instanceof Anthropic.RateLimitError) {
    return new ClaudeApiError("rate_limit", error.message, error);
  }
  if (error instanceof Anthropic.InternalServerError) {
    return new ClaudeApiError("overloaded", error.message, error);
  }
  // Above the APIError branch on purpose: APIConnectionTimeoutError extends
  // APIConnectionError extends APIError, so the generic branch would swallow
  // both and this kind would be unreachable. One check covers the timeout too.
  if (error instanceof Anthropic.APIConnectionError) {
    return new ClaudeApiError("connection", error.message, error);
  }
  if (error instanceof Anthropic.APIError) {
    return new ClaudeApiError("api", error.message, error);
  }
  return new ClaudeApiError("unknown", errorMessage(error), error);
}

// The model's answer as FieldValues. A free-text field is present exactly when
// it was enabled for the request: a disabled field is neither declared in the
// tool schema nor read from the response. A choice field may also be absent
// when enabled — the model chose none, or answered off the list — and absent
// means "write nothing" (#308). Exported for tests.
export function validateMetadataInput(
  input: unknown,
  fields: ReadonlySet<MetadataField>,
  settings: ChoiceSettings,
): FieldValues {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ClaudeApiError("api", "Tool input was not an object");
  }
  const obj = input as Record<string, unknown>;
  const out: FieldValues = {};
  for (const field of METADATA_FIELDS) {
    if (!fields.has(field)) continue;
    const value = obj[field];
    const values = choiceValues(settings, field);
    if (values) {
      // A choice field never fails the request: none, a missing value and an
      // off-list value all mean "write nothing", so the free-text fields that
      // arrived correctly are kept (#308). For a field that must answer, the
      // absence is reported by metadata.ts, which knows whether it would have
      // been written (#322).
      if (typeof value === "string" && values.includes(value)) {
        out[field] = value;
      }
      continue;
    }
    if (typeof value !== "string") {
      throw new ClaudeApiError(
        "api",
        `Tool input field '${field}' is missing or not a string`,
      );
    }
    out[field] = value;
  }
  // No `else` branches: a disabled field is not declared by buildToolSchema,
  // so a volunteered one is already off-schema, and metadata.ts guards its
  // write on the same enabledFields that built this set — the value could
  // never be read. Validating it anyway meant a malformed value failed the
  // whole generation, discarding the fields that arrived correctly, over a
  // field the user switched off. An off-schema field is ignored, like every
  // other unexpected key.
  return out;
}

// One client per API key. Constructing it per call meant one per note, each
// starting with an empty connection pool, so a run of CLI calls paid TLS setup
// repeatedly and forfeited keep-alive reuse (#207). Keyed on the key so a settings change is
// never served by a stale client.
let cachedClient: { apiKey: string; client: Anthropic } | undefined;

function getClient(apiKey: string): Anthropic {
  if (cachedClient !== undefined && cachedClient.apiKey === apiKey) {
    return cachedClient.client;
  }
  cachedClient = {
    apiKey,
    // Allowing browser compatibility mode — safe within Obsidian's Electron-controlled environment under current use cases.
    client: new Anthropic({
      apiKey,
      dangerouslyAllowBrowser: true,
      maxRetries: SDK_MAX_RETRIES,
    }),
  };
  return cachedClient.client;
}

// For tests. mock.module is per-file but this module loads once, so a client
// built under one file's mocked SDK would otherwise be served to another file
// using the same key.
export function resetClientCache(): void {
  cachedClient = undefined;
}

export async function callClaudeForMetadata(
  system: string,
  userMessage: string,
  settings: MetadataConfig,
  options: CallClaudeOptions = {},
): Promise<FieldValues> {
  const anthropic = getClient(settings.anthropicApiKey);

  const fields = enabledFields(settings);
  const tool = buildToolSchema(fields, settings);
  const family = modelFamily(settings.anthropicModel);
  const effort = effortFor(settings.anthropicModel, options.effort);
  const autoToolChoice = family.toolChoice === "auto";

  let message: Awaited<ReturnType<typeof anthropic.messages.create>>;
  // Said as the request is handed to the SDK, never on an aborted signal,
  // which the SDK refuses without sending (#401). The SDK may still be
  // building the request, and a cancel during a 200's body read stays at this
  // stage too; the notice's "may have been billed" is true of both.
  if (!options.signal?.aborted) options.onStart?.();
  try {
    message = await anthropic.messages.create(
      {
        model: settings.anthropicModel,
        max_tokens: family.maxTokens,
        system: autoToolChoice
          ? `${system}\n\n${TOOL_CALL_INSTRUCTION}`
          : system,
        messages: [{ role: "user", content: userMessage }],
        tools: [tool],
        tool_choice: autoToolChoice
          ? { type: "auto" }
          : { type: "tool", name: TOOL_NAME },
        ...(effort && { output_config: { effort } }),
      },
      {
        timeout: REQUEST_TIMEOUT_MS,
        signal: options.signal,
      },
    );
  } catch (error) {
    if (isAbortError(error)) throw error;
    // On an aborted signal the SDK throws its own APIUserAbortError, an
    // APIError not named AbortError, which classifyError would wrap as an API
    // failure. Turned into the AbortError every caller already recognizes, so
    // a ClaudeApiError is never a cancel (#401).
    if (error instanceof Anthropic.APIUserAbortError) {
      const abort = new Error(error.message, { cause: error });
      abort.name = "AbortError";
      throw abort;
    }
    // A 200 whose body would not parse: the SDK passes the SyntaxError through
    // unwrapped, and it is a reply all the same (#401).
    if (error instanceof SyntaxError) {
      const unreadable = new ClaudeApiError("api", error.message, error);
      unreadable.responded = true;
      throw unreadable;
    }
    throw classifyError(error);
  }

  // From here the answer is in hand and billed: any failure reading it is a
  // reply, marked `responded`, so a cancel that lands beside it cannot hide
  // it. A ClaudeApiError is marked as itself, keeping its name and stack;
  // anything else is wrapped, keeping it as the cause (#401).
  try {
    return readAnswer(message, fields, settings, options);
  } catch (error) {
    const read =
      error instanceof ClaudeApiError
        ? error
        : new ClaudeApiError("unknown", errorMessage(error), error);
    read.responded = true;
    throw read;
  }
}

function readAnswer(
  message: Anthropic.Message,
  fields: ReadonlySet<MetadataField>,
  settings: MetadataConfig,
  options: CallClaudeOptions,
): FieldValues {
  // Read only for a caller that wants it, and only when the response carries
  // it: a missing usage object is no reason to fail an answer.
  if (options.onUsage && message.usage) {
    options.onUsage({
      inputTokens: message.usage.input_tokens,
      outputTokens: message.usage.output_tokens,
    });
  }

  // Checked before the content blocks, because a truncated tool call can still
  // parse. validateMetadataInput only asserts the fields are strings, not that
  // they are complete, so a description cut off mid-sentence would be written
  // to frontmatter with nothing to signal it (#174). Not retryable: the same
  // prompt overflows the same way, so it is a configuration problem rather
  // than a blip.
  if (message.stop_reason === "max_tokens") {
    throw new ClaudeApiError(
      "api",
      "Response was truncated at the token limit; the generated metadata would have been incomplete",
    );
  }

  if (!Array.isArray(message.content)) {
    throw new ClaudeApiError("api", "Response had no content blocks");
  }
  const toolUses = message.content.filter(
    (block): block is Anthropic.ToolUseBlock => block.type === "tool_use",
  );
  const toolUse = toolUses.find((block) => block.name === TOOL_NAME);
  if (toolUse === undefined) {
    if (toolUses.length > 0) {
      const names = toolUses.map((block) => block.name).join(", ");
      throw new ClaudeApiError(
        "api",
        `Model called unexpected tool(s): ${names}`,
      );
    }
    throw new ClaudeApiError("api", "Model did not call the metadata tool");
  }
  return validateMetadataInput(toolUse.input, fields, settings);
}
