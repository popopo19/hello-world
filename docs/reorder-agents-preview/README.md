# Reorder agents: preview

Screenshots of the project's agent list (sidebar), light and dark. About 130 KB in total.

- `1-list-with-handles-*`: each agent has a drag handle.
- `2-mid-drag-*`: Tester is being dragged; the line shows where it will land (the mid-drag events are dispatched by hand, since a real drag cannot be held in a headless window).
- `3-after-drop-*`: Tester is second.
- `index.html` shows them all. `shoot.ts` is the throwaway script that made them (`npx tsx docs/reorder-agents-preview/shoot.ts docs/reorder-agents-preview`, after a build).

Preview only: do not land this folder on main.
