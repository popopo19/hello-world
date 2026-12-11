# Home dashboard preview (branch only, never for main)

Before/after screenshots of the new Dashboard page, light and dark. Open `index.html` to compare them.

- **before** = main (e8753b7): the app opens on the library; approvals are on their own "Approvals" page.
- **after** = this branch: the app opens on "Dashboard" with Approvals (project and standalone), Running (projects, agents up) and Usage. The waiting count sits on the Dashboard entry.

Scenes: nothing running (fresh app), approvals waiting with agents running (a project agent asking to commit, a standalone agent asking to run a command, a second standalone agent working), and all quiet (spend shown).

Regenerate: `npm run build`, then `npx tsx docs/home-dashboard-preview/capture.ts <app root> <out> before|after`. Uses the scripted agents, no AI model. Total size under 1 MB.
