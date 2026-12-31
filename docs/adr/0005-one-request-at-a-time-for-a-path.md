# One request at a time for a path

While Metadator works on a note, a second command for the same path is turned away. Otherwise both commands could find the description empty, pay for an answer and only then discover that one would have done. The CLI and the command palette share the list of busy paths.

Obsidian changes the path on the file itself when it's renamed. The worker keeps the name it started with so it can free that name when it finishes. The new name is free already. Unloading the plugin tells all its workers to stop.

## Considered Options

- **Check only when writing.** It can save the user's edit, but the second request has already gone out.
- **Allow one run in the whole vault.** It covers a rename too, at the cost of making an unrelated note wait for a slow answer.
