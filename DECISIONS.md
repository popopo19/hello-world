# Decisions

Choices the spec does not cover, or where you settled an ambiguity.

## Settled by you (2026-12-10)
- **A missing permission asks.** The agent waits while you choose: allow once, allow always, or deny.
- **Committing is a grant** (`git_commit`). Without it, the agent's request to commit asks you.
- **Arch Linux only** for now.

## Permissions
- **Three states:** granted, not granted (asks), and turned off (blocked without asking).
- **Some rules cannot be granted.** Agent file tools never leave the worktree, symlinks included.
- **Grants are read on every action,** so revoking one works mid-run. The template version stays fixed for the run; agent overrides are live.
- **"Always" is narrow.** For a command it allows that exact command, not all commands.
- **Command allowlist:** an exact command, or a prefix ending in ` *`. A wildcard never matches shell syntax, so `npm test *` does not allow `npm test; rm x`.
- **Approved once, then run:** a command still gets a read-only worktree if `write_files` is not granted.

## Sandbox
- **Claude's own Bash tool is removed.** Agents use our `run_command`, so every command runs in `bubblewrap`: no network, home folder, environment or other processes by default.
- **The Claude CLI also runs in `bubblewrap`,** with its network (for the model) and `~/.claude` (for login). Its file tools ask our permission handler every time; if the handler fails, access is refused.
- **Only `/usr` tools are visible.** Toolchains in your home folder (nvm, cargo) are not.
- **Each run's MCP server is a private unix socket** that only that run's sandbox can see. There is no port or token.

## Git
- **The app makes commits, when an agent calls `git_commit`.** Worktrees share the repo's `.git`, so an agent running git itself could move `main`. Agents never get write access to it.
- **The app runs git without hooks, and ignores your global git config,** because agents control the files. So pre-commit hooks and Git LFS do not run on agent commits.
- **Nested git repos are refused** at commit time; their config could run programs.
- **`read_default_branch` exposes all history,** including other agents' branches and `.git/config`. If a remote URL contains a token, do not grant it.
- **Deleting an agent keeps its branch.** Reusing the name creates `name-2`.

## Data
- **Deleted agents are hidden, not erased,** so past runs and logs stay readable.
- **After a crash,** running runs become cancelled and waiting approvals are dropped. Sessions can be resumed.
- **Costs on a Claude subscription are estimates** reported by the CLI.

## Window (milestone 2)
- **The core does not depend on Electron.** `src/main` is a thin layer, so the core is tested without a window.
- **The window gets one typed bridge** and no Node access. The main process checks every argument and runs one copy of the app at a time.
- **Requests appear beside the agent as well as in the inbox,** so you can answer where you are.
- **Example agents (Implementer, Reviewer) ship with nothing allowed.** So does Lead, added in milestone 3.
- **A new task continues the agent's last conversation** unless you tick "Start fresh". Until memory arrives (milestone 4), a fresh start remembers nothing.
- **Only permissions that work today are shown.** The others appear with their milestones.
- **An agent override can also be "Ask me",** to take back something its template allows.
- **Data lives in `~/.local/share/friendship`,** or `FRIENDSHIP_DATA_DIR`.

## Calls between agents (milestone 3)
- **A request to interrupt goes away by itself** if the busy agent finishes first. The call then goes ahead.
- **Interrupting pauses the busy agent's run,** answers the caller in the same conversation, then carries on.
- **Call timeouts do not count time spent waiting for you.** Background tasks have no timeout.
- **A background task outlives the run that assigned it,** but not the app being closed.
- **A call refused by a guard is still recorded,** and counts as a message.
- **"Continue" restarts an agent's message count; "Double its limit" lasts.**
