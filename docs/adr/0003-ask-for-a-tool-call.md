# Ask for a tool call

Metadator gives Claude one tool, `submit_metadata`. Its arguments are the fields the note needs. The plugin checks what came back before it writes anything. A paragraph that happens to contain a pair of braces has no say in what goes in the note.

The instructions go in the system message. The note goes between tags named afresh for each request, since a note about markup can itself contain `</article>` and end the passage early.

The Claude adapter knows which models can be made to call the tool. For the others it asks in words and leaves the choice to the model, which can still decline. The adapter also turns the SDK's errors into the few kinds the plugin acts on. Changing providers would mean rewriting it.

## Considered Options

- **Ask for JSON in the reply.** The first parser took everything from the first opening brace to the last closing one. Trying several matches helped, but still left the plugin guessing which part of a reply was the answer.
- **Force the call every time.** It gives the strongest assurance of an answer in the right form, but rules out models that refuse that setting.
