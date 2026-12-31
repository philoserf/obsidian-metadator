# Build for the vault

A build checks the types and formatting, runs the linter and tests, bundles the plugin and copies it and the manifest into the vault named in the local settings. With no destination set it stops at the bundle. To check a change without installing it, run `bun run check`.

The release carries a fresh bundle. A checkout needs a build, and it's up to the maintainer to run the checks before shipping.

## Considered Options

- **Keep `main.js` in git.** A checkout had a ready-made plugin, but a change to the source could land without the matching bundle. The history has whole commits just to catch it up.
- **Run the checks and publish from GitHub.** It gave a second check on what shipped. The workflows were retired in favor of the tools already used locally.
