# A run can fail after it writes

A run can leave a new description, fail to write the title and get no usable kind. Metadator reports all three together. If unloading the plugin stopped the work it also names the fields it never reached. An error is no assurance the file stayed as it was.

A field counts as unanswered only if Metadator would have written it. A kind the author filled in while Claude was working can settle the question just as well as one that was there to begin with.

Version 5.5.1 tried to say when a request cut short might have been billed. Version 5.5.2 took that change back. A cancellation alone can't settle the bill. For this one installation a race confined to the few seconds of a call is generally left alone unless it can lose data.

## Considered Options

- **Report the first trouble.** It makes for a short notice, but a second run to fix the title could still leave the kind unanswered.
- **Say nothing changed when no write succeeded.** That used to cover a run in which every write threw. It gave the same assurance as finding the note already in order.
