# What goes in the note

Metadator writes a description, a title and, when asked, an eyebrow and a kind. Each takes one value in the note's frontmatter. The body is left as the author wrote it.

Tags were the last field that took a list. With them went the question of which of the old values to keep, which to add and how to tell two spellings of the same tag apart. A note keeps whatever tags it has. Adding another field now takes a change to the plugin.

## Considered Options

- **Let the settings name any number of keys and values.** An early version could put the same pair on every note. It gave the user a way to fill in constants, though nothing about the note went into choosing them.
- **Keep tags as an option.** It would save a separate pass over the notes, but even with tags switched off the plugin would still need a second way to write a field.
