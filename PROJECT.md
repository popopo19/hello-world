# friendship

A desktop app for running several AI coding agents on your projects. You keep a library of agents, add them (or whole teams) to a project, give them tasks, and approve what they ask to do. Each agent works on its own branch, in its own copy of the code. Nothing is allowed until the user grants it.

## Design

Electron, React and TypeScript, with SQLite for storage. Needs Node 24 or later. Arch Linux only for now.

### Where things are

- `src/core`: all the app's logic. It does not depend on Electron, so it is tested without a window. `orchestrator.ts` is the centre: it starts runs and connects the parts below.
  - `permissions/`: decides what an agent may do. Every action goes through `gate.ts`.
  - `sandbox/`: runs commands and the agents' programs inside `bubblewrap`.
  - `mcp/`: the tools agents are given.
  - `runtime/`: one adapter for each way to run an agent: Claude Code, Codex, Aider and built-in.
  - `workspace/`: git branches, worktrees and merging.
  - `context/`: the project doc and agents' memory.
  - `calls.ts`: agents asking each other questions and handing out tasks.
  - `store.ts` and `db/`: the database. To change its structure, add to the end of `db/migrations.ts`; never edit an earlier entry.
- `src/main`: a thin Electron layer. `handlers.ts` checks every argument that comes from the window.
- `src/renderer`: the window. It reaches the app only through the calls listed in `src/shared/api.ts`.
- `src/shared`: types both sides use.
- `tests`: unit tests, and window tests in `tests/e2e`.

To add something the window can do: add it to `src/shared/api.ts`, handle it in `src/main/handlers.ts`, and put the logic in `src/core`.

### Rules that must not break

- A permission that has not been granted asks the user. One that is turned off is blocked without asking.
- Agents never write outside their own worktree. No permission can change that.
- Files in a worktree are untrusted. The app's own git commands run with hooks and the user's git settings off.
- The window has no access to Node. API keys never leave the main process.
- What agents write is shown as Markdown, with no images loaded and no raw HTML.

## Context

### Commands

- `npm start`: build and open the app.
- `npm run build`: build only (`scripts/build.mjs`).
- `npm run typecheck`: check types.
- `npm test`: unit tests (vitest).
- `npm run test:e2e`: build, then test the real window with scripted agents (Playwright). It uses no AI model.
- `npm run install-app`: build, then add friendship to the application menu and the desktop. It points at this checkout, so moving the folder breaks the entry. Run it again after updates to rebuild.
- `npm run demo`: runs `scripts/milestone1.ts`, a script that shows the core working without a window.

### Good to know

- A fresh worktree has no `node_modules`, and agents' commands have no network unless it is granted. So the commands above may not work there until dependencies are available. If you could not run the tests, say so.
- The app's data is in `~/.local/share/friendship`. For experiments, set `FRIENDSHIP_DATA_DIR` to another folder.
- Update the window tests when you change a button or label, because they find things by the text on screen.
- The window's calls are all listed in `src/shared/api.ts`: templates (including duplicate), teams, projects, agents, runs, approvals, memory, project doc, to-dos, project files, usage and budgets, settings and keys, an agent's Changes tab (commit, merge, update from main), YOLO mode, standalone agents, extra read access, reordering agents, and the local model server (status, start, stop, install, models, import, remove).
- The window opens on a home Dashboard (sections for approvals, running projects and agents, usage, and a read-only "Local models" card; there is no separate Approvals page). Other areas: library, usage, settings (including Appearance: System, Light or Dark), per-project pages (with team, memory, calls, the project doc, To-do and Files), and a "Standalone agents" list in the sidebar. The look is clean and near-monochrome (Vercel-style). Design tokens are at the top of `src/renderer/style.css`; icons are inline SVG in `components/icons.tsx`; `components/switch.tsx` is the shared on/off switch.
- Project doc tab: rendered Markdown by default; the raw editor shows only after Edit. The doc box (view and editor) fills the pane's width and at least about half its height, follows window resizes, and scrolls long lines and code blocks inside itself (checked at 1600px and 760px by `docScaleTest`).
- Project agents have no "⋯" button. Right-click, the ContextMenu key or Shift+F10 on a focused row opens a menu with Delete, which reuses the existing remove dialog.
- To-do: each project has three columns, Open, In progress and Completed (max 500 per project). The user adds, edits, reorders, moves between columns (drag the whole card from anywhere except its buttons, menu and details text, with a drop line or column outline shown; or a "Move" menu on each card; or Alt+Up/Down on a focused card), and deletes. The add form and edit dialog also have a Status select (Open, In progress, Completed), done as add/edit then move. Agents get `read_todos` (ungranted by default; results marked as user-written data, not instructions) and, behind a separate "Edit to-dos" permission (Always/Ask/Never, ungranted by default), can add, edit, change status and reorder. Agents can never delete to-dos; standalone agents are refused. YOLO never overrides Never. Cards show "Last changed by <agent>" when an agent changed them.
- Files (main 0bdf351b): each project has a Files tab. Row actions are icon buttons with tooltips and full aria-labels. The user adds files with the native picker; the app keeps copies in `<data dir>/projects/<id>/files/` (caps: 20 MB per file, 200 MB and 200 files per project, flat names). Agents get `list_project_files`, `read_project_file` and `write_project_file` through the permissions "Read project files" and "Write project files" (Always/Ask/Never, nothing granted by default). Agents cannot delete or rename. .html/.htm files have an "Open in browser" button (window only, asks first): it opens a copy in `<data dir>/tmp-open/<random>/` with a Content-Security-Policy line prepended (blocks scripts and outside loads); see DECISIONS.md. The folder is not mounted in any sandbox. Project delete does not exist yet; whoever adds it must call `removeAll`. The real window and picker are unchecked.
- Removed features: the activity graph, checkpoints and "Restore to here" (main e9e440fa), and the message board (main bf065ca6, with its agent tools `post_update` and `read_board`). The audit log is kept, including the "auto-allowed" mark, which is now only in the database, not shown in the window. Old graph and board tables stay unused in the database, and an old `snapshots.git` folder may remain on disk. Old stored `read_board` / `post_update` permission values load and are dropped, granting nothing.
- Teams and templates: a team member is an independent copy of an agent template (own settings, no link to the library). A team can also create a team-only agent that is not in the library. The library has a Duplicate button for templates. Every permissions list (library, team member, project agent and standalone editors share one component) has a "Search permissions" box that only hides rows by name or description; Escape or Clear resets it, and saving still saves every permission.
- Local models (Ollama; on main): all window-only, with strict schemas, `confirm: true` for downloads and deletes, and no agent path. Logic is in `src/core/localserver.ts`, `ollama-models.ts`, `ollama-curated.ts` and `ollama-import.ts`. The server binds to 127.0.0.1:11434 only. Install goes into `<data dir>/ollama/` from the latest official Linux release, checked against two checksums from the same GitHub release, with a safe unpacker; a user's own Ollama is used if found and never touched. The Models panel lists, shows, pulls (progress and Cancel) and deletes models; six curated tool-calling models have sizes and a disk/RAM fit check; "Other model name" is allowed with a warning; "Add your own model (.gguf)" imports a file picked with the native picker (copied into the model store, no chat-template option). The agent editor lists installed models and blocks Save for non-tool models on the Built-in runtime. "Remove local models and Ollama" deletes only the app-made folder. Custom servers have a "free / runs on this computer" setting for the cost rule. Window tests use a fake installer and importer, enabled only by `FRIENDSHIP_FAKE_OLLAMA=1` with `FRIENDSHIP_E2E=1`. A real install, pull and import worked in a throwaway data dir; the UI has not been seen in a real window.
- YOLO mode: a per-project switch (and a per-standalone-agent switch), in memory only (off after every restart), with a red bar at the top of the app while on. See DECISIONS.md. YOLO never covers Extra read access.
- Chat and Calls width: an agent's chat and the project's Calls view use the full width of the window (no fixed max-width, no centred column); long lines and code blocks scroll inside their own box. A window test checks 1600px and 760px.
- Standalone agents: agents that belong to no project, with no repo, branches or worktree. Each works in its own folder: an app-made one at `<data dir>/standalone/<agent id>/`, or an existing folder chosen with the native picker (never deleted, never shared, refused if it is the home folder, a login folder, the app data folder or a project repo). The add dialog follows the add-project flow (same layout and validation, with the template or Blank choice). They appear in the sidebar under "Standalone agents". They have no doc, to-dos, files, Changes, team or agent-to-agent calls. A "Blank agent" option means no template, no memory and nothing granted.
- Extra read access: a per-agent, read-only list of folders and files chosen by the user with the native picker. Mounted read-only in the sandbox; refuses home, login folders, the app data folder, other agents' folders and secret-looking files; hides `.git` and secrets inside granted folders; warns when the agent also has network. Code is in `permissions/read-grants.ts` and `permissions/secrets.ts`.
- Reorder agents: project agents have no drag handle; drag the whole row (or focus it and press Alt+Up/Down) to reorder, and a plain click still opens it; the order is saved in the database. On main.
- Agents cannot write git metadata from their sandbox, and the user's project folder often has uncommitted work, which can block `merge_branch` and `git apply --index`. If a merge is blocked, the user commits or stashes local changes, then applies a diff from a terminal, for example `git diff <main-sha> <commit> -- . ':!docs/<name>-preview' | git apply --index`, commits, and re-runs typecheck, tests and e2e.
- Main dependencies: `better-sqlite3`, `@modelcontextprotocol/sdk`, `@anthropic-ai/sdk`, `zod`, `react-markdown`. Built with esbuild and vite.

## Decisions

The full list is in `DECISIONS.md`. Read it before changing how permissions, the sandbox or agent calls behave, and add to it when something new is settled.
- **Activity graph (settled with the user, 2026-12-10): Agents' actions show as a graph, with a Graph tab on each agent and a project-wide graph. Actors (the user, agents) and events are nodes. Reads show; denied actions and pending approvals do not. Each event group is a checkpoint: the app saves a snapshot of the agent's worktree on the agent's own branch and records the conversation position. A "Restore to here" button rewinds the agent's files and conversation to that point, after the user confirms. Graphs update live.** (2026-12-10, Project Manager). Why: Record the user's settled choices for the activity graph feature.
- **YOLO mode (settled with the user, 2026-12-10; not yet merged to main): A per-project switch, kept in memory only, so it is off after every app start. While on, the gate allows anything that would have asked the user. It never overrides a permission that is turned off or the hard rules (worktree boundary, symlinks, home folder and logins), and network, budget, interrupt and communication-limit prompts still ask. Auto-allowed actions leave no lasting grants and are marked "auto-allowed" in the audit log and the graph. Turning it on needs the user's confirmation, and a red bar at the top of the app shows while any project has it on. Agents cannot see or change it; only the window can.** (2026-12-10, Project Manager). Why: Record the settled YOLO mode behaviour, using Lead's wording.
- **YOLO mode update (2026-12-10): merged to main (66b8143, 1e3fcf5). Test results on the merged main and a final Reviewer check are not yet confirmed. Still open with the user: whether merging into main under YOLO should always ask (it currently auto-allows, and the confirm dialog says so). Calls and handed-off tasks are tagged auto-allowed in the audit log but not on the graph.** (2026-12-10, Project Manager). Why: The earlier entry said "not yet merged"; YOLO is now on main, so record that and what remains unverified.
- **YOLO mode status (2026-12-10): code is on main, but the final main commit has not been verified. Unit tests passed 275/275 and typecheck was clean on an earlier tree; the window tests failed in 3 of 3 runs there (restore-dialog step and failed-run check). A fix for a blank window (React dedupe in scripts/build.mjs, 4127c834) is on main. Reviewer found no High or Medium issues by reading the code. Verification and extra tests are under way. Still open with the user: whether merging into main under YOLO should always ask (it currently auto-allows).** (2026-12-10, Project Manager). Why: Earlier YOLO entries are out of date; record the real, unverified state.
- **YOLO mode status (2026-12-10, supersedes earlier YOLO status notes): merged to main and, per Implementer 2's report to Lead, green on main 01b0369: typecheck clean, 278/278 unit tests, window tests passing in 3 of 3 runs. Reviewer found no High or Medium issues. The earlier window-test failures went away after the React dedupe fix (4127c834); the cause was not proven. Still open: whether merging into main under YOLO should always ask (it auto-allows now, is covered by a test, and the confirm dialog says so); calls and handed-off tasks are tagged auto-allowed in the audit log but not on the graph; the red bar has not been checked in a real window.** (2026-12-10, Project Manager). Why: Record the verified state of YOLO mode and what is still open.
- ****Activity graph removed (user request, 2026-12-11; supersedes the earlier activity graph decision): the user found the graphs not helpful. The Graph tabs, project graph, checkpoints and "Restore to here" are gone (main e9e440fa). The audit log stays. Old tables are left unused; no migration was added. Checks reported by Merger: typecheck clean, 367/367 unit tests, window tests passing, run on the tree just before the final cleanup commit.**** (2026-12-11, Project Manager). Why: Record the user's decision to drop the graph feature.
- ****User answers (2026-12-12): (1) Under YOLO, merging into main stays auto-allowed with no prompt (current behaviour kept). (2) Nothing specific was meant by "default-agent highlight"; no change. (3) The Dashboard is the landing page; agent activity on it shows status only; the budget warning comes at 80%.**** (2026-12-12, Project Manager). Why: Record the user's answers to the open YOLO merge and dashboard questions.
