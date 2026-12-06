import {
  type App,
  PluginSettingTab,
  SecretComponent,
  type SettingDefinitionItem,
} from "obsidian";
import type MetadataToolPlugin from "./main";
import {
  areFieldNamesDistinct,
  CHOICE_VALUE_MAX_LENGTH,
  CHOICE_VALUES_KEY,
  CHOICE_VALUES_MAX,
  type ChoiceValuesKey,
  DEFAULT_SETTINGS,
  type FIELD_NAME_KEY,
  type FIELD_PROMPT_KEY,
  FIELDS,
  type FieldDescriptor,
  isModelId,
  MAX_CONTENT_TOKEN_LIMIT,
  METADATA_FIELDS,
  type MetadataField,
  type MetadataToolSettings,
  MODEL_OPTION_LABELS,
  PROMPT_MAX_LENGTH,
  TRUNCATE_METHOD_LABELS,
  WRITE_POLICY_LABELS,
} from "./settings";
import { migrateSettings } from "./settingsMigrate";

export const SETTINGS_SAVE_DEBOUNCE_MS = 400;

// Every write-policy row starts with this; a field's descriptor may add why
// its default is what it is.
const POLICY_TEXT =
  '"Always regenerate": replace on every run; "Preserve existing": only write when the field is empty.';

// Extracted so the timing is testable without rendering a settings tab.
export function createDebouncer(
  commit: () => void,
  delayMs: number = SETTINGS_SAVE_DEBOUNCE_MS,
): { schedule: () => void; flush: () => void; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    schedule() {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        commit();
      }, delayMs);
    },
    // Runs the pending commit now. A no-op when nothing is pending, so hide()
    // can call it unconditionally without writing settings that did not change.
    flush() {
      if (timer === undefined) return;
      clearTimeout(timer);
      timer = undefined;
      commit();
    },
    // Drops the pending commit without running it.
    cancel() {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    },
  };
}

// The name a new key is suggested under. Generic on purpose, so another plugin
// that needs an Anthropic key can pick the same secret.
const SUGGESTED_KEY_NAME = "anthropic-api-key";

/**
 * What the API key row says about the secret it points at. The plugin row and
 * Settings → Keychain are separate screens, and the secret's name syncs with
 * data.json while its value stays on the device that stored it — so on a
 * second device the row holds a name the keychain does not have, and nothing
 * else says what to call the secret. Reads names only, never values.
 */
export function apiKeyStatus(id: string, onDevice: readonly string[]): string {
  if (!id) {
    return `Choose or create a keychain secret holding your Anthropic API key. Naming it "${SUGGESTED_KEY_NAME}" lets other plugins use the same key.`;
  }
  return onDevice.includes(id)
    ? `Uses the keychain secret "${id}".`
    : `This device's keychain has no secret named "${id}". Add your key in Settings → Keychain under that name, or choose another secret here.`;
}

type FieldNameKey = (typeof FIELD_NAME_KEY)[MetadataField];
type PromptKey = (typeof FIELD_PROMPT_KEY)[MetadataField];
const CHOICE_KEYS: ReadonlySet<string> = new Set(
  Object.values(CHOICE_VALUES_KEY),
);

// A choice list is edited as one comma-separated line. Splitting here and
// nowhere else means the stored value is always the array the load path reads.
function splitChoices(value: string): string[] {
  return value.split(",").map((v) => v.trim());
}

// Declarative settings (Obsidian 1.13.0, #282). Obsidian renders the
// definitions, indexes every row for settings search, and hands each control
// change to setControlValue. `validate` rejects a value inline and stores
// nothing — which also retires #203's snap-back: a half-typed value now shows
// a message instead of being reverted before the user finishes typing.
export class MetadataToolSettingTab extends PluginSettingTab {
  plugin: MetadataToolPlugin;

  // One debouncer for every field: a burst of keystrokes in a prompt is one
  // disk write, not one per character (#177). Settings change in memory at
  // once; hide() flushes, so closing the tab never strands an edit.
  private readonly save = createDebouncer(() => {
    void this.plugin.saveSettings();
  });

  constructor(app: App, plugin: MetadataToolPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  // Sync replaced data.json under a running plugin. A save still pending from
  // an edit here would fire after the reload and write the adopted settings
  // straight back — nothing lost, but a write the change did not need, which
  // Sync then carries to every other device. So the save is dropped before the
  // reload, not flushed (flushing would clobber the incoming file), and the
  // tab re-renders from what was adopted. An edit made here in the debounce
  // window loses to the synced file.
  async reloadSettings(load: () => Promise<void>): Promise<void> {
    this.save.cancel();
    await load();
    this.update();
  }

  // Obsidian does not await hide(), so the flush is fire-and-forget.
  override hide(): void {
    this.save.flush();
    super.hide();
  }

  // Every write goes through migrateSettings, the path a reload takes, so a
  // control stores exactly what the next load would produce: a field name is
  // trimmed, an emptied prompt falls back to its default. The default
  // implementation would store the raw value.
  override getControlValue(key: string): unknown {
    const value = (this.plugin.settings as unknown as Record<string, unknown>)[
      key
    ];
    return Array.isArray(value) ? value.join(", ") : value;
  }

  override setControlValue(key: string, value: unknown): void {
    const stored =
      CHOICE_KEYS.has(key) && typeof value === "string"
        ? splitChoices(value)
        : value;
    const result = migrateSettings({ ...this.plugin.settings, [key]: stored });
    if (result.kind !== "ok") return;
    this.plugin.settings = result.settings;
    this.save.schedule();
    // The truncate and field toggles disable other rows.
    this.refreshDomState();
  }

  private fieldName(
    label: string,
    key: FieldNameKey,
    disabled?: () => boolean,
  ) {
    return {
      name: `${label} field name`,
      desc: `Frontmatter field name for ${label.toLowerCase()}.`,
      control: {
        type: "text" as const,
        key,
        placeholder: DEFAULT_SETTINGS[key],
        ...(disabled && { disabled }),
        // The names must all differ, or one field's write clobbers another's
        // in the note (#200). Checked as if every field were on: an
        // inert name that collides would be reset by the load path the moment
        // it was stored (#248), so it is refused here instead.
        validate: (value: string) =>
          areFieldNamesDistinct({
            ...this.plugin.settings,
            [key]: value.trim() || DEFAULT_SETTINGS[key],
            ...Object.fromEntries(
              METADATA_FIELDS.map((f) => [FIELDS[f].enableKey, true]),
            ),
          })
            ? undefined
            : `Must differ from the other frontmatter field names.`,
      },
    };
  }

  private prompt(label: string, key: PromptKey, disabled?: () => boolean) {
    return {
      name: `${label} prompt`,
      desc: `Instructions for ${label.toLowerCase()} generation, at most ${PROMPT_MAX_LENGTH} characters.`,
      control: {
        type: "textarea" as const,
        key,
        ...(disabled && { disabled }),
        validate: (value: string) =>
          value.length > PROMPT_MAX_LENGTH
            ? `At most ${PROMPT_MAX_LENGTH} characters.`
            : undefined,
      },
    };
  }

  // Takes the descriptor's choice part whole, so the row's key and the rule
  // its text states cannot come from two different fields.
  private choices(
    label: string,
    choice: NonNullable<FieldDescriptor["choice"]>,
    disabled?: () => boolean,
  ) {
    const key: ChoiceValuesKey = choice.valuesKey;
    return {
      name: `${label} values`,
      desc: !choice.allowsNone
        ? `The values ${label.toLowerCase()} may take, separated by commas. The model must pick one; when it names none from the list, nothing is written and the run says so. An existing value off the list is never replaced.`
        : `The values ${label.toLowerCase()} may take, separated by commas. The model picks one or none; anything else it returns is not written. An existing value off the list is never replaced.`,
      control: {
        type: "text" as const,
        key,
        placeholder: DEFAULT_SETTINGS[key].join(", "),
        ...(disabled && { disabled }),
        validate: (value: string) => {
          const values = splitChoices(value).filter((v) => v !== "");
          if (values.length === 0) return "At least one value.";
          if (values.length > CHOICE_VALUES_MAX) {
            return `At most ${CHOICE_VALUES_MAX} values.`;
          }
          return values.some((v) => v.length > CHOICE_VALUE_MAX_LENGTH)
            ? `Each value at most ${CHOICE_VALUE_MAX_LENGTH} characters.`
            : undefined;
        },
      },
    };
  }

  private policy(field: MetadataField, disabled: () => boolean) {
    const d: FieldDescriptor = FIELDS[field];
    return {
      name: `${d.label} write policy`,
      desc: d.policyReason ? `${POLICY_TEXT} ${d.policyReason}` : POLICY_TEXT,
      control: {
        type: "dropdown" as const,
        key: d.policyKey,
        options: WRITE_POLICY_LABELS,
        disabled,
      },
    };
  }

  // One field's group: its toggle, then the rows the toggle governs.
  private fieldGroup(field: MetadataField, disabled: () => boolean) {
    const d: FieldDescriptor = FIELDS[field];
    return {
      type: "group" as const,
      heading: d.label,
      items: [
        {
          name: `Enable ${d.label.toLowerCase()}`,
          desc: d.toggleDescription,
          control: { type: "toggle" as const, key: d.enableKey },
        },
        this.fieldName(d.label, d.nameKey, disabled),
        ...(d.choice ? [this.choices(d.label, d.choice, disabled)] : []),
        this.prompt(d.label, d.promptKey, disabled),
      ],
    };
  }

  private boundedInt(max: number) {
    return (value: number) =>
      Number.isInteger(value) && value > 0 && value <= max
        ? undefined
        : `A whole number from 1 to ${max}.`;
  }

  override getSettingDefinitions(): SettingDefinitionItem[] {
    const settings = (): MetadataToolSettings => this.plugin.settings;
    const truncateOff = () => !settings().truncateContent;
    // A field that is off is never asked for or written, so its name, prompt
    // and policy rows have nothing to configure (#305).
    const fieldOff = (field: MetadataField) => () =>
      !settings()[FIELDS[field].enableKey];

    return [
      {
        type: "group",
        heading: "Anthropic API",
        items: [
          {
            name: "API key",
            desc: `${apiKeyStatus(
              settings().anthropicApiKeySecret,
              this.app.secretStorage.listSecrets(),
            )} Get a key at console.anthropic.com. Keychain secrets stay on the device that stores them; only the name syncs. Running a command sends the note's content to the Anthropic API.`,
            // No declarative secret control exists, so this row is drawn by
            // hand; it saves through the same setControlValue as the rest.
            render: (setting) => {
              new SecretComponent(this.app, setting.controlEl)
                .setValue(settings().anthropicApiKeySecret)
                .onChange((id) => {
                  this.setControlValue("anthropicApiKeySecret", id);
                  // Re-render so the description reports the new secret.
                  this.update();
                });
            },
          },
          {
            name: "Model",
            desc: "Pick a suggestion or type any Anthropic model id. A partial id is not saved.",
            aliases: Object.values(MODEL_OPTION_LABELS),
            // A text input backed by a datalist rather than a dropdown, so a
            // model released after this build can be typed in. No declarative
            // control offers suggestions, so this row is drawn by hand.
            render: (setting) => {
              setting.addText((text) => {
                const listId = "metadator-model-options";
                const list = setting.controlEl.createEl("datalist");
                list.id = listId;
                for (const [model, label] of Object.entries(
                  MODEL_OPTION_LABELS,
                )) {
                  const option = list.createEl("option");
                  option.value = model;
                  option.label = label;
                }
                text.inputEl.setAttribute("list", listId);
                text
                  .setPlaceholder(DEFAULT_SETTINGS.anthropicModel)
                  .setValue(settings().anthropicModel)
                  .onChange((value) => {
                    // Every prefix of a model id is itself malformed, so only
                    // a well-formed id is stored.
                    const model = value.trim();
                    if (isModelId(model)) {
                      this.setControlValue("anthropicModel", model);
                    }
                  });
              });
            },
          },
          {
            name: "Debug logging",
            desc: "Log each API request's note path, model, timing, sizes and token counts, and the error when one fails, to the developer console under [Metadator] (View → Toggle Developer Tools). Note content and generated metadata are not logged. Failed writes and failed runs are logged whether this is on or not.",
            control: { type: "toggle", key: "debugLogging" },
          },
        ],
      },
      {
        type: "group",
        heading: "Write policy",
        items: [
          ...METADATA_FIELDS.map((field) =>
            this.policy(field, fieldOff(field)),
          ),
          {
            name: "Truncate content",
            desc: "Limit content sent to the API to reduce costs.",
            control: { type: "toggle", key: "truncateContent" },
          },
          {
            name: "Content token limit",
            desc: "Maximum number of tokens of note content sent to the API.",
            control: {
              type: "number",
              key: "contentTokenLimit",
              min: 1,
              max: MAX_CONTENT_TOKEN_LIMIT,
              step: 1,
              validate: this.boundedInt(MAX_CONTENT_TOKEN_LIMIT),
              disabled: truncateOff,
            },
          },
          {
            name: "Truncate method",
            desc: "How to truncate long content.",
            control: {
              type: "dropdown",
              key: "truncateMethod",
              options: TRUNCATE_METHOD_LABELS,
              disabled: truncateOff,
            },
          },
        ],
      },
      ...METADATA_FIELDS.map((field) =>
        this.fieldGroup(field, fieldOff(field)),
      ),
    ];
  }
}
