# IBM Bob

Run [IBM Bob Shell](https://bob.ibm.com/docs/shell) in T3 Code with your Bob account, modes, and skills. This provider is part of the unofficial Bob fork and is not in official T3 Code.

## Set up Bob

1. Install Bob Shell on the server machine: `npm install -g @ibm/bob`.
2. Open **Settings → Providers**, enable **IBM Bob** (it is off by default), and refresh. Set **Binary path** if `bob` isn't on `PATH`.
3. Sign in from Bob's provider settings, or set `BOB_API_KEY` in the instance's environment variables. If you already signed in with `bob` in a terminal, T3 Code uses that sign-in.

On macOS and Windows, Bob opens the sign-in page in the server machine's own browser. On a Linux server, T3 Code shows the link instead. If the page can't load after you sign in on another device, copy its full address and paste it into T3 Code.

The first time you send a message, Bob may ask you to accept the IBM license in the thread. To sign out, use Bob Shell.

## Modes and skills

- **Modes**: Pick **Agent** (default), **Plan**, or **Ask** in the **Mode** selector next to the model. Custom modes from `~/.bob/settings/custom_modes.yaml` and the project's `.bob/custom_modes.yaml` appear there too.
- **Skills**: Type `/` to run a skill from `~/.bob/skills` or the project's `.bob/skills`. Bob Shell's own built-in commands are not listed.
- **Model**: Bob chooses the model itself, so there is nothing to pick.

## Permission modes

- **Supervised**: Asks before Bob writes files or runs commands. Reading files, and tools you already approved in Bob, run without asking. **Always allow** lasts for that Bob task, including after you reopen the thread.
- **Full access**: Bob approves its own tool calls, but still asks about protected operations, such as files outside the project.

**Auto** and **Auto-accept edits** are not supported and fall back to Supervised.

If you marked a folder as untrusted in Bob, its threads can't start. Run `bob` in that folder to trust it, then send again.

## Usage and limits

[Usage](./usage.md) reads the Bobcoins Bob spent on each machine, including spend outside T3 Code. Bob records only Bobcoins, so the other figures are estimates. Cost uses IBM's list price of $0.50 per Bobcoin. Tokens assume 500,000 per Bobcoin and appear as **Other**; the real number varies by model and task.

To track a monthly allowance, set **Monthly Bobcoin limit** and the reset day, time, and time zone in Bob's provider settings. Use the same values on every machine: T3 Code adds their spend together. Spend on machines that aren't connected is not counted.

## Limitations

- Bob can't write thread titles for T3 Code, commit messages, or PR descriptions. Choose another [text generation model](./text-generation.md) for those.
- Bob's subagents show their task and final reply, not the steps in between.
