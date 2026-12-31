# Try the models on the vault

Metadator uses Sonnet 5 by default. On 25 notes with a kind already set it agreed with the note 19 times. Haiku 5.5 agreed 15 times. At low effort Sonnet 5 agreed 20 times. Models made to call the tool get low effort, though the trial showed no saving in time or tokens on Sonnet 5.

The comparison takes note paths at the command line and prepares each note as the plugin would. The notes stay out of this public repository. The comparison costs real money and runs separately from the build. Agreement with one person's filing choices says little about how well a model writes titles.

The slowest of 40 successful calls on 20 notes with Sonnet 5 and Opus 5.5 took a little over six seconds. Three times that, rounded up to five seconds, gave the minimum we'd set of 20 seconds. That's how long one attempt gets. With two retries left to the SDK a stalled request can keep a note busy for about a minute plus the waits between tries.

## Considered Options

- **Switch to Haiku 5.5.** It can take the same forced tool call, but missed four more kinds on the same notes.
- **Allow a minute per attempt.** It leaves room for a much slower reply than any we saw and can tie up the note for three minutes.
