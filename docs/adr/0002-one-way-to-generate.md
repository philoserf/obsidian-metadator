# One way to generate

The command and the CLI give the same worker a file and get the same account of what happened. The command turns it into a notice and the CLI into JSON. Changing the words of a notice can't change what a script does.

The folder command was the first to need this split. It had to work through a folder without putting up a notice for every note. The folder command is gone, but the worker can still run outside Obsidian given something to read and write a note for it. The script that compares models can use the very prompt the plugin sends.

## Considered Options

- **Have the worker put up notices.** It saves passing the outcome back while there's only one command. Every other caller then needs a way to silence it and find out what it said.
- **Load Obsidian in the comparison script.** The package supplies types alone. The script would have to stand in for Obsidian just to put a prompt together.
