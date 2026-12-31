# The key stays on the device

Metadator saves the name of an Obsidian secret with the settings. Sync carries the name to a second device, where the settings tab can say which secret to add without reading its value. The command gets the key from Obsidian when it runs.

Each device has to be set up once. Version 4 could put a key from an old settings file into the keychain. Version 5 drops the old setting, so someone coming straight from version 3 has to supply the key again.

## Considered Options

- **Keep the key in the settings.** Setting up one device was enough, but every copy of the settings file carried a working API key in plain text.
- **Keep importing old keys.** It saves a step on an upgrade this installation has already made and leaves a second place the plugin knows to look for a key.
