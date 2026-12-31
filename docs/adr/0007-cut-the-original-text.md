# Cut the original text

Metadator counts roughly how many tokens the note will take. Each match remembers where it begins and ends, so keeping a run of tokens takes one cut from the original text. A code block keeps its indentation and a link keeps its punctuation.

Spaces and tabs count for nothing, since a space often goes with the word that follows it. A final match for anything else that isn't whitespace keeps emoji and Markdown marks in the count. The limit is a guide to how much to send. It won't tell what the call will cost.

## Considered Options

- **Join the tokens again.** It saved keeping the positions, but spaces the count skipped were gone for good. Putting spaces between matches added them where the author had written none.
- **Count words alone.** It works passably for plain English prose and misses much of a note made of symbols or written in a script the word pattern overlooks.
