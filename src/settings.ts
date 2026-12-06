import type { TruncateMethod } from "./content/truncate";

export const PROMPT_MAX_LENGTH = 1000;

// Ceiling for the numeric setting. Without one "positive integer" was the only
// rule, so an all-digit paste became a precision-lossy double that still
// satisfied n > 0 (#184). Context windows currently run 200k-1M tokens, so a
// content limit above that is meaningless rather than dangerous. Rounded generously so this does not
// have to track model specifications.
export const MAX_CONTENT_TOKEN_LIMIT = 1_000_000;

// Bump CURRENT_SCHEMA_VERSION whenever a new migration is added to MIGRATIONS
// in settingsMigrate.ts. Each migration's key is the schema version it produces.
export const CURRENT_SCHEMA_VERSION = 8;

export interface MetadataToolSettings {
  schemaVersion: number;

  // ID of the API key in Obsidian's secret storage (Settings → Keychain),
  // never the key: data.json is plaintext and Obsidian Sync copies it to every
  // device (#281). The key is resolved into a MetadataConfig at use.
  anthropicApiKeySecret: string;
  anthropicModel: string;

  // Field names in frontmatter
  descriptionFieldName: string;
  titleFieldName: string;
  eyebrowFieldName: string;
  kindFieldName: string;

  // Feature toggles, one per field. A field that is off is not asked for, not
  // in the prompt, and never written (#305).
  enableDescription: boolean;
  enableTitle: boolean;
  enableEyebrow: boolean;
  enableKind: boolean;
  debugLogging: boolean;

  // Content truncation
  truncateContent: boolean;
  contentTokenLimit: number;
  truncateMethod: TruncateMethod;

  // Write policy, one per field
  descriptionPolicy: WritePolicy;
  titlePolicy: WritePolicy;
  eyebrowPolicy: WritePolicy;
  kindPolicy: WritePolicy;

  // Prompts
  descriptionPrompt: string;
  titlePrompt: string;
  eyebrowPrompt: string;
  kindPrompt: string;

  // The values a choice field may take (#308). Anything else the model
  // returns is not written.
  eyebrowValues: string[];
  kindValues: string[];
}

// Settings with the API key resolved out of secret storage. Built in one
// place, MetadataToolPlugin.config(), when a command runs, and never saved.
export type MetadataConfig = MetadataToolSettings & { anthropicApiKey: string };

// Shape of an Anthropic model id, deliberately loose. A well-formed but
// unknown id reaches the API and fails there with a clear error, which is a
// better outcome than silently resetting the user's choice to the default.
const MODEL_ID_PATTERN = /^claude-[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MODEL_ID_MAX_LENGTH = 100;

// The generated fields, in prompt order. Every layer walks this list and reads
// each field's facts from its descriptor in FIELDS, so a field is added by
// declaring it there, not by editing each layer.
export type MetadataField = "description" | "title" | "eyebrow" | "kind";

// Values keyed by field ("title", "eyebrow"), not by the configured
// frontmatter name. Partial: a field left out has no value in this record.
// T defaults to string: the model's answer and a dry run's plan. The CLI's
// read-back of the note is FieldValues<unknown>, since a frontmatter value can
// be a list or a number. One name for all three (#361).
export type FieldValues<T = string> = Partial<Record<MetadataField, T>>;

// The settings keys whose values have type T, so a descriptor cannot point a
// field's toggle at a string or its values at a single string. The name and
// prompt keys are narrowed by spelling too, since every string setting
// (policy, model, key secret) would otherwise satisfy them.
type SettingsKey<T> = {
  [K in keyof MetadataToolSettings]: MetadataToolSettings[K] extends T
    ? K
    : never;
}[keyof MetadataToolSettings];

// Everything about one field (#354). Two kinds: a free-text field takes
// whatever string the model writes; a choice field (one with `choice`) takes
// one of a configured list, and where `allowsNone` says so, nothing at all
// when none applies (#308, #322).
export interface FieldDescriptor {
  label: string;
  nameKey: Extract<SettingsKey<string>, `${string}FieldName`>;
  enableKey: SettingsKey<boolean>;
  policyKey: SettingsKey<WritePolicy>;
  promptKey: Extract<SettingsKey<string>, `${string}Prompt`>;
  // What the tool schema tells the model the property is.
  schemaDescription: string;
  // The settings tab's text for this field's toggle, and why its write policy
  // defaults as it does, where that needs saying.
  toggleDescription: string;
  policyReason?: string;
  choice?: {
    valuesKey: SettingsKey<string[]>;
    // Whether "none" is an answer. Most notes have no eyebrow, so none is the
    // usual answer there; every note has a kind, so none is wrong and the
    // field is not offered it (#322). A declaration, not a setting: which
    // fields admit none is a fact about the field, not a preference.
    allowsNone: boolean;
  };
}

export const FIELDS = {
  description: {
    label: "Description",
    nameKey: "descriptionFieldName",
    enableKey: "enableDescription",
    policyKey: "descriptionPolicy",
    promptKey: "descriptionPrompt",
    schemaDescription:
      "Brief summary of the article. Follow the user's description instructions.",
    toggleDescription:
      "Generate description metadata. When off, a description is not requested and an existing value is left as it is.",
  },
  title: {
    label: "Title",
    nameKey: "titleFieldName",
    enableKey: "enableTitle",
    policyKey: "titlePolicy",
    promptKey: "titlePrompt",
    schemaDescription:
      "Concise title for the article. Follow the user's title instructions.",
    toggleDescription:
      "Generate title metadata. When off, a title is not requested and an existing value is left as it is.",
    policyReason:
      '"Preserve existing" is the default because a title is often kept in sync by another plugin or relied on by a publisher.',
  },
  eyebrow: {
    label: "Eyebrow",
    nameKey: "eyebrowFieldName",
    enableKey: "enableEyebrow",
    policyKey: "eyebrowPolicy",
    promptKey: "eyebrowPrompt",
    schemaDescription:
      "The article's form. Follow the user's eyebrow instructions; an empty string means none applies.",
    toggleDescription:
      "Name a note's form from a fixed list, such as Poem, Fiction or Quotation, and write nothing when none applies. When off, an eyebrow is not requested and an existing value is left as it is.",
    policyReason:
      '"Preserve existing" is the default because a form set by hand is a decision.',
    choice: { valuesKey: "eyebrowValues", allowsNone: true },
  },
  kind: {
    label: "Kind",
    nameKey: "kindFieldName",
    enableKey: "enableKind",
    policyKey: "kindPolicy",
    promptKey: "kindPrompt",
    schemaDescription:
      "What the note is. Follow the user's kind instructions; one value always applies.",
    toggleDescription:
      "Name what a note is from a fixed list, such as reference, writing or project. Every note has one, so the model must choose a value; when it names none from the list, kind is not written and the run says so. When off, a kind is not requested and an existing value is left as it is.",
    policyReason:
      '"Preserve existing" is the default because triage and templates set kind. To check an existing kind, switch to "Always regenerate" and use a dry run.',
    choice: { valuesKey: "kindValues", allowsNone: false },
  },
} as const satisfies Record<MetadataField, FieldDescriptor>;

// In prompt order: the order FIELDS declares them. Built from FIELDS so it
// cannot leave a field out; `satisfies` above keeps FIELDS and MetadataField
// in step both ways.
export const METADATA_FIELDS = Object.keys(FIELDS) as readonly MetadataField[];

type Fields = typeof FIELDS;
type RequiredFacet = Exclude<keyof FieldDescriptor, "choice" | "policyReason">;
type FieldMap<K extends RequiredFacet> = {
  readonly [F in MetadataField]: Fields[F][K];
};

// One facet of every descriptor, keyed by field. The cast is the one place
// Object.fromEntries' loose type is narrowed back to what the loop builds.
function fieldMap<K extends RequiredFacet>(facet: K): FieldMap<K> {
  return Object.fromEntries(
    METADATA_FIELDS.map((f) => [f, FIELDS[f][facet]]),
  ) as FieldMap<K>;
}

export const FIELD_LABEL = fieldMap("label");
export const FIELD_NAME_KEY = fieldMap("nameKey");
export const FIELD_ENABLE_KEY = fieldMap("enableKey");
export const FIELD_POLICY_KEY = fieldMap("policyKey");
export const FIELD_PROMPT_KEY = fieldMap("promptKey");
export const FIELD_SCHEMA_DESCRIPTION = fieldMap("schemaDescription");

// The fields that declare a choice part.
export type ChoiceField = {
  [F in MetadataField]: Fields[F] extends { choice: object } ? F : never;
}[MetadataField];

type ChoiceFacet<
  F extends ChoiceField,
  K extends "valuesKey" | "allowsNone",
> = Fields[F] extends { choice: Record<K, infer V> } ? V : never;

function choiceMap<K extends "valuesKey" | "allowsNone">(
  facet: K,
): { readonly [F in ChoiceField]: ChoiceFacet<F, K> } {
  const out: Partial<Record<MetadataField, unknown>> = {};
  for (const f of METADATA_FIELDS) {
    // Widened to the interface, where `choice` is optional on every field.
    const descriptor: FieldDescriptor = FIELDS[f];
    if (descriptor.choice) out[f] = descriptor.choice[facet];
  }
  return out as { readonly [F in ChoiceField]: ChoiceFacet<F, K> };
}

// The choice fields and where each keeps its allowed values. A field absent
// here is free text.
export const CHOICE_VALUES_KEY = choiceMap("valuesKey");
export const CHOICE_ALLOWS_NONE = choiceMap("allowsNone");

export type ChoiceValuesKey = (typeof CHOICE_VALUES_KEY)[ChoiceField];
// The settings a choice field reads its values from.
export type ChoiceSettings = Pick<MetadataToolSettings, ChoiceValuesKey>;

// Every settings key some field's descriptor names: the per-field settings,
// as opposed to the plugin-wide ones.
export type FieldSettingKey =
  | Fields[MetadataField]["nameKey" | "enableKey" | "policyKey" | "promptKey"]
  | ChoiceValuesKey;

function isChoiceField(field: MetadataField): field is ChoiceField {
  return Object.hasOwn(CHOICE_VALUES_KEY, field);
}

// A choice field that must name a value: no "none" in its schema, and an
// answer off the list is reported rather than passed over in silence.
export function requiresChoice(field: MetadataField): boolean {
  return isChoiceField(field) && !CHOICE_ALLOWS_NONE[field];
}

// Bounds on a choice list, so a stray paste cannot become a tool schema of
// thousands of values.
export const CHOICE_VALUES_MAX = 20;
export const CHOICE_VALUE_MAX_LENGTH = 50;

// The allowed values of a choice field, or undefined for a free-text field.
export function choiceValues(
  settings: ChoiceSettings,
  field: MetadataField,
): readonly string[] | undefined {
  return isChoiceField(field) ? settings[CHOICE_VALUES_KEY[field]] : undefined;
}

type FieldToggles = Pick<
  MetadataToolSettings,
  (typeof FIELD_ENABLE_KEY)[MetadataField]
>;

// The one answer to "which fields does a run generate?". The command, the CLI
// handler, the tool schema, the prompt and the write loop all
// read it, so no two of them can disagree about a field being on (#305).
export function enabledFields(settings: FieldToggles): Set<MetadataField> {
  return new Set(METADATA_FIELDS.filter((f) => settings[FIELD_ENABLE_KEY[f]]));
}

export function anyFieldEnabled(settings: FieldToggles): boolean {
  return enabledFields(settings).size > 0;
}

// What every entry point says when every field is off. One string, so the
// Notice and the CLI error name the same settings.
export const NO_FIELDS_ENABLED_MESSAGE =
  "Nothing to generate: every field is switched off in Settings → Metadator.";

// The frontmatter field names must differ. If they collide, the writes
// clobber each other in the user's note rather than in plugin state: the
// description is written and then the title overwrites the same key, the run
// reports success, and nothing surfaces the loss (#200).
//
// Shared so the load-time and edit-time rules cannot drift apart, the same
// reason isEmptyValue lives on its own.
export function areFieldNamesDistinct(
  names: Pick<MetadataToolSettings, (typeof FIELD_NAME_KEY)[MetadataField]> &
    FieldToggles,
): boolean {
  // Only the names actually in use. A disabled field's name is inert —
  // shouldGenerate does not consult it, buildPrompt omits its instruction, and
  // the write loop never queues an update for it — so a stale value there
  // cannot clobber anything and must not be treated as if it could (#248).
  const inUse = [...enabledFields(names)].map((f) => names[FIELD_NAME_KEY[f]]);
  return new Set(inUse).size === inUse.length;
}

export function isModelId(value: string): boolean {
  return value.length <= MODEL_ID_MAX_LENGTH && MODEL_ID_PATTERN.test(value);
}

// Each of these records is both the option list and the display labels: the
// keys are the enumeration, the values are what the settings tab renders.
// Iterate with Object.entries and test membership with Object.hasOwn, so
// adding an option is a one-line edit in one place.

// Models offered in the settings dropdown. A convenience, not a constraint:
// anthropicModel accepts any well-formed model id (see isModelId), so a model
// released after this build can be typed in without a code change — hence the
// open `string` key rather than a closed union.
export const MODEL_OPTION_LABELS: Record<string, string> = {
  "claude-sonnet-5": "Claude Sonnet 5",
  "claude-opus-5": "Claude Opus 5",
  "claude-fable-5-1": "Claude Fable 5.1",
  "claude-haiku-5-5": "Claude Haiku 5.5",
};

// Keyed by TruncateMethod rather than deriving it: the type is defined in
// content/truncate.ts and imported here, deliberately, so content/ never
// imports settings. Annotating the record this way gets the same
// exhaustiveness check while keeping that dependency pointing the right way.
export const TRUNCATE_METHOD_LABELS: Record<TruncateMethod, string> = {
  head_only: "Beginning only",
  head_tail: "Beginning and end",
  heading: "Headings and summaries",
};

// One policy per field, because the fields are kept differently (#252):
// `description` is cheap and disposable, so it is fine to replace; `title` is
// often externally synced and load-bearing, so it defaults to being left
// alone. eyebrow's and kind's reasons sit with their defaults in
// DEFAULT_SETTINGS. One vocabulary for all of them, so "always regenerate" is
// a single idea you turn on per field. This record is the enumeration — see the note above
// MODEL_OPTION_LABELS.
export const WRITE_POLICY_LABELS = {
  regenerate: "Always regenerate",
  preserve: "Preserve existing",
};

export type WritePolicy = keyof typeof WRITE_POLICY_LABELS;

export const DEFAULT_SETTINGS: MetadataToolSettings = {
  schemaVersion: CURRENT_SCHEMA_VERSION,

  anthropicApiKeySecret: "",
  anthropicModel: "claude-sonnet-5",

  descriptionFieldName: "description",
  titleFieldName: "title",
  eyebrowFieldName: "eyebrow",
  kindFieldName: "kind",

  enableDescription: true,
  enableTitle: true,
  // Off by default: a note's form is a publishing concern, and turning it on
  // changes what every run asks for.
  enableEyebrow: false,
  // Off by default too: the vault's triage and templates set kind today, and
  // an upgrade should not start asking for it unbidden (#322).
  enableKind: false,
  debugLogging: false,

  truncateContent: true,
  contentTokenLimit: 1000,
  truncateMethod: "head_only",

  // Defaults differ per field on purpose. description regenerates because it
  // is cheap and disposable; title preserves because it is frequently kept in
  // sync by another plugin or relied on by a publisher, and rewriting it
  // silently changes a note's public identity.
  descriptionPolicy: "regenerate",
  titlePolicy: "preserve",
  // A form set by hand is a decision, not a draft to refresh.
  eyebrowPolicy: "preserve",
  // A kind set by triage or a template is kept. dry-run plans with the policy,
  // so checking an existing kind means switching to regenerate first.
  kindPolicy: "preserve",

  // These are starting points a user is expected to edit, so they are written
  // as rules a model can actually check itself against rather than adjectives
  // ("concise but useful") that it cannot. The title prompt also closes a
  // failure this codebase has had to handle downstream: titles came back
  // wrapped in quotation marks often enough that stripSurroundingQuotes exists
  // to unwrap them. Saying so here is a fix at the source; that function stays
  // as a backstop.
  descriptionPrompt:
    'Write 1-2 sentences, at most 40 words, saying what the note covers and its most useful specifics. Begin with the subject itself — no "This note...", "This article..." or similar preamble. Do not restate the title. Use plain present-tense prose.',
  titlePrompt:
    "Write a title in sentence case: capitalize only the first word and proper nouns. Keep it under 10 words, state the topic directly, and leave out adjectives that add no information. Return the title text only — no surrounding quotation marks and no trailing punctuation.",
  // Most notes are essays and get nothing, so the prompt names that answer
  // as plainly as the three forms.
  eyebrowPrompt:
    "Name the piece's form. Poem: verse. Fiction: a story, or a voice that is not the author's own. Quotation: chiefly someone else's words, quoted. Anything else, including any essay, gets none.",
  eyebrowValues: ["Poem", "Fiction", "Quotation"],
  // Writing-vs-reference is the hard call, so the prompt gives the test the
  // vault's triage uses for it: whose voice, and written for whom.
  kindPrompt:
    "Name what the note is. reference: material consulted rather than authored: clippings, summaries of others' work, how-tos, explanations, glossaries, documentation, or a chatbot's reply. writing: the author's own writing for a reader, in the author's voice: essays, explainers, fiction, poems, recipes. principle: a framework or mental model the author lives by. config: dotfiles, tool configuration, agent prompts, CLAUDE.md files. project: a repo note, plan, worklist or practice plan. log: a running list or log. Between writing and reference, ask whose voice the text is in and whether it is written for a reader.",
  // journal, index and archive are vault kinds too, left out on purpose:
  // journals and indexes come from templates and their own folders, and
  // archiving is a decision about a note, not a reading of it (#322).
  kindValues: ["reference", "writing", "principle", "config", "project", "log"],
};
