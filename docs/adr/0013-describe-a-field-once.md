# Describe a field once

Each field has one entry that tells Metadator how to ask for it, recognize an answer and find its settings. The prompt, the tool, the settings tab and the writer all work from those entries.

An eyebrow names the form of a piece, and sometimes none of the forms fits. Claude can say so by returning an empty string. A kind says what the note is, and every note has one. Its list has no empty answer. If Claude gives a kind outside the list, the other fields can still be used, but the missing kind has to be accounted for.

A new field still needs a name in the type, defaults and a way to bring old settings along.

## Considered Options

- **Keep a table for each use.** It made any one table easy to read, but a field could appear in the settings and be missing from the prompt.
- **Treat all choices alike.** One rule would do, at the cost of either insisting on an eyebrow for every piece or letting a missing kind pass unnoticed.
