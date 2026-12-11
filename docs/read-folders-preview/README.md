# Extra read access: preview (screenshots only)

Branch-only screenshots of the per-agent **Extra read access** panel (milestone 12), light and dark. Not meant for main.
Open `index.html` to see them side by side. The native folder/file picker is the system's own dialog and cannot be captured, so
the "add" step is shown by its result (the path in the list).

| # | Screen |
|---|--------|
| 01 | Permissions tab of a standalone agent, no paths yet |
| 02 | A folder (a git repository, so it carries the note) and a file added |
| 03 | Network switched to Allow: the warning in the panel |
| 04 | The same warning in the approval prompt of a network request |
| 05 | The YOLO confirm dialog: reads through Extra read access always ask |
| 06 | A path that went missing is marked, and skipped when the agent starts |
| 07 | The same panel on a project agent |

Regenerate: `npm run build`, then `npx tsx docs/read-folders-preview/shots.ts docs/read-folders-preview` (uses the scripted e2e app, no AI model).
