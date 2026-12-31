# One note per command

Metadator works on one named note. To cover a folder, a script chooses the paths, starts a run for each and decides when to stop. This replaces ADR 0004. The plugin no longer counts a folder, asks for an override or keeps a second schedule of retries. A script can spend just as much on a folder and has to set its own limits.

The Obsidian CLI stops waiting after a few milliseconds. If there's nothing to do, `metadator:generate` can say so in time. Otherwise it gives back an identifier to ask about with `metadator:result`. The result says what the note holds, even after an error, since some writes may have gone through. If reading the note back fails too, the original error stands.

The last 50 runs are kept in memory and unloading the plugin loses them all. While it's loaded no two runs get the same identifier. Asking too late can turn up nothing, but it can't turn up somebody else's note.

## Considered Options

- **Keep the folder command (ADR 0004).** It gave progress and a stop button without a script. The plugin had to decide how many notes were too many and which failures should stop the rest.
- **Wait and print the answer.** One command would do the job, but by the time Claude answered there was seldom a caller left to hear it.
