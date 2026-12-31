# A newer settings file

When Sync brings a settings file from a newer version than this copy understands, Metadator uses its defaults and leaves the file alone. A device behind on updates can't erase a setting another device just added.

Each change to the file has a number. An older file goes through the intervening changes in order, and a missing step stops the upgrade. Even taking tags out warranted a new number, or an older copy could have saved the tag settings straight back.

A file arriving through Sync cancels a local edit still waiting to be saved. That edit can be lost, but loading a file doesn't send a change back to the other device.

## Considered Options

- **Keep the keys this copy knows and save as usual.** It lets the older device keep editing, but the next save loses anything it didn't recognize.
- **Finish the pending save before reloading.** It keeps the last local edit by writing over the file that just arrived.
