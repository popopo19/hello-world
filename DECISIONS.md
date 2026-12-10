# Decisions

Choices the spec does not cover, or where you settled an ambiguity.

## Settled by you (2026-12-10)
- **A missing permission asks.** The agent waits while you choose: allow once, allow always, or deny.
- **Committing is a grant** (`git_commit`). Without it, the agent's request to commit asks you.
- **Arch Linux only** for now.

## Permissions
- **Three states:** granted, not granted (asks), and turned off (blocked without asking).
- **Some rules cannot be granted.** Agents never write outside their worktree, symlinks included.
- **Reading your project folder is a grant** (`read_project`), so agents can see files you have not committed. It is read-only and leaves out `.git`. It is unavailable if the folder is your home folder or holds a login.
- **Grants are read on every action,** so revoking one works mid-run. The template version stays fixed for the run; agent overrides are live.
- **Allowing a command can also add it to that agent's approved commands.** You can edit the entry first. It never grants the network.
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
- **Agents review each other through `read_agent_work`,** which shows committed work only and needs `read_default_branch`, but not permission to run commands.
- **`read_default_branch` exposes all history,** including other agents' branches and `.git/config`. If a remote URL contains a token, do not grant it.
- **Deleting an agent keeps its branch.** Reusing the name creates `name-2`.

## Data
- **A team is a list of library agents.** Adding one to a project skips names already there, and later changes to the team do not affect projects.
- **An agent in the library can be deleted only when no project uses it.**
- **Deleted agents are hidden, not erased,** so past runs and logs stay readable.
- **After a crash,** running runs become cancelled and waiting approvals are dropped. Sessions can be resumed.
- **Costs on a Claude subscription are estimates** reported by the CLI.

## Window (milestone 2)
- **The core does not depend on Electron.** `src/main` is a thin layer, so the core is tested without a window.
- **The window gets one typed bridge** and no Node access. The main process checks every argument and runs one copy of the app at a time.
- **Requests appear beside the agent as well as in the inbox,** so you can answer where you are.
- **Example agents (Implementer, Reviewer) ship with nothing allowed.** So does Lead, added in milestone 3.
- **A new task continues the agent's last conversation** unless you tick "Start fresh". A fresh start still gets the agent's memory.
- **An agent override can also be "Ask me",** to take back something its template allows.
- **What agents write is shown as Markdown.** Images in it are never loaded, because an image's address could carry project data out. Raw HTML is shown as text, and web links open in your browser.
- **Data lives in `~/.local/share/friendship`,** or `FRIENDSHIP_DATA_DIR`.

## Calls between agents (milestone 3)
- **A request to interrupt goes away by itself** if the busy agent finishes first. The call then goes ahead.
- **Interrupting pauses the busy agent's run,** answers the caller in the same conversation, then carries on.
- **Call timeouts do not count time spent waiting for you.** Background tasks have no timeout.
- **Whoever gave out a task always hears back.** When it ends, the agent that gave it is woken in the same conversation, and reports to whoever asked it. Nobody has to wait or poll.
- **A task is not done until everything handed on from it is,** and the agent has seen the results.
- **Stopping an agent yourself wakes nobody,** or they might work around you. They are told with your next message.
- **You get a desktop notification when your task is done,** unless the app is in front.
- **A background task outlives the run that assigned it,** but not the app being closed.
- **A call refused by a guard is still recorded,** and counts as a message.
- **"Continue" restarts an agent's message count; "Double its limit" lasts.**

## Memory, board and doc (milestone 4)
- **Every agent gets the project doc,** but only agents allowed to read the board get new posts.
- **A cancelled task leaves no memory.** If the summary model fails, the task and result are saved as plain text.
- **You cannot save the doc over someone else's change.** You load the latest version first.
- **Copying the doc into the repo is a button.** It commits only `PROJECT.md` to the default branch, as you, and refuses if files there are uncommitted.

## Money and time (milestone 5)
- **Command-line agents report running totals,** checked with Claude Code, so each run is charged only for what is new.
- **"Continue without a limit" lasts for that task.** "Raise the budget" adds the same amount again on top of what is spent.
- **A model with no price counts as free,** so budgets cannot stop it. Add its price in Settings.
- **Merging, committing and updating a branch as yourself** are on an agent's Changes tab.

## Models and runtimes (milestone 6)
- **API keys need a system password manager** (KWallet or GNOME Keyring). Without one the app refuses to save them, because Electron would only scramble them.
- **A saved Anthropic or OpenAI key is also used by Claude Code or Codex,** in place of their own login.
- **Codex works only through our tools.** Aider acts by itself, so it runs only if reading, writing and git history are allowed.

## Activity graph (milestone 7)
- **What is shown.** Actors (you, each agent) and events are nodes. An event is something an agent did that was allowed: read, write, update, delete, run a command, git commit, post, ask another agent, hand out a task. Denied, blocked and still-waiting actions are never events; the gate reports an action only after it says yes. A question or task is recorded only once it passes the call guards.
- **Groups.** Each run starts a group. A run is a request from you, or one agent's question/task to another (shown as an edge between the two groups), or an automatic report. Actions nest in the group until the run ends. Calls and tasks are edges from the event to the other agent's group, using the existing calls table.
- **Summaries are made from a template, with no model:** the request (cut to 80 characters), then counts such as "Edited 3 files, ran 2 commands, committed". There is no failure path. Request text, file names and messages are agent-written, so the window shows them as Markdown.
- **Aider is not in the graph**, because it acts by itself and never asks our gate. Its groups and checkpoints still exist.
- **Checkpoints are made by the app only.** When a group closes, before the agent is free again, the app saves the worktree as a commit under `refs/friendship/checkpoints/<agent>/<n>`, using the app's own git (no hooks, no user settings), a temporary index, and untracked files included. It is never on `refs/heads`, so it is never merged and never in the branch's log; the branch, the real index and main do not move. A worktree with a nested repository gets no checkpoint (the run is not affected; the reason is in the audit log). There is no agent tool, and agents cannot write to the shared refs.
- **Recorded with each checkpoint:** the branch tip, the run's session id and a position in the conversation (the newest run-event id). After a crash, open groups are closed, nothing is deleted, and the last checkpoint is offered for restoring.
- **"Restore to here" is for you only.** It needs `confirm: true`, is refused while the agent runs (or stops it first with `stopFirst`), and works only on a checkpoint of that same agent. While it runs the agent takes no new work. It first saves what is about to be lost under `refs/friendship/discarded/<agent>/<time>`, so nothing is truly lost. Then it puts files back (only inside the worktree, with the same path checks as the file tools; nothing changes if any path fails), moves the agent's branch back to where it was at the checkpoint, and hides later groups and checkpoints (kept in the database). It is written to the audit log.
- **The conversation is not truncated, it is restarted.** No runtime can cut a session short, so after a rewind the agent starts a fresh session and is told what happened, with a short transcript up to the checkpoint. The same goes for every runtime.
- **Other agents.** Tasks the agent handed out from the discarded part keep running; the graph marks that edge "from discarded history". Calls waiting on this agent, and its own unfinished questions, are cancelled, and the other agent is told in its next message.
- **Discarded history is hidden,** except a call or task made in it, which stays as a flagged node so the other agent's work still has something to hang from.

## Defaults from the spec that you had not decided
- **App closed during a run:** it stops cleanly, and your next message continues it.
- **Conflicts when merging:** nothing changes, and you are told which files conflict.
- **Branches are not updated automatically.** Use "Update from main".
- **Provider down or rate limited:** the run fails with the reason. There is no fallback model.
