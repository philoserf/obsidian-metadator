# A folder one note at a time

Superseded by [ADR 0011](0011-one-note-per-command.md).

The folder command walks the folder and its subfolders, counts the notes that need work and asks before starting. It works on one note at a time, so stopping it leaves at most one request under way. A large run takes an explicit override. Repeated failures that look likely to affect every note stop the run.

The count tells how many notes may change. A request can be tried again, so it can't tell how many requests the run will make.

## Considered Options

- **Count every file in the folder.** Easy to explain, but a folder with thousands of finished notes and one new one would get the same warning as an untouched vault.
- **Carry on after every failure.** One bad note can't hold up the others, but a bad key gets tried on the whole folder.
