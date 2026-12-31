# hello world

A desktop app for running several AI coding agents on your projects, while you stay in control of what they can do.

![The hello world app showing a project, its teams of agents and a chat with one of them](docs/images/helloworld-screenshot.png)

## What you can do

- **Run several agents at once** using Claude Code, Codex, Aider or the built-in agent.
- **Use hosted or local models.** Local models run through Ollama.
- **Keep a library of agents** and reuse them across projects, one at a time or as ready-made groups ("starter packs").
- **Organize agents into teams**, and make copies of an agent to share the work.
- **Give agents work** by chatting with them.
- **Track work on a task board** that agents can read and update, if you let them.
- **Let agents work together** by asking each other questions and handing over tasks.
- **Keep work separate.** In a project, each agent has its own git branch and its own copy of the code.
- **Review and merge** each agent's changes.
- **Watch cost and token use**, and set budgets.
- **Use standalone agents** that work in a plain folder, outside any project.
- **Open a terminal** for your project inside the app.

## Staying in control

- Agents have no permissions until you give them. When one needs something you haven't decided on, you are asked.
- Anything you turn off is blocked.
- Agent commands run in a sandbox.
- Agents can't write outside their own working folder unless you give them write access to another one.
- If you want fewer questions, you can choose to:
  - always allow certain actions for an agent;
  - let a chosen agent approve other agents' requests;
  - turn on "YOLO mode", which skips most questions.

## How to run it

**Arch Linux only for now.**

You need:

- Node 24 or later, installed as a system package (`/usr/bin/node`)
- `git` and `bubblewrap`
- `base-devel` and `python` (used during installation)
- A way to reach a model: Claude Code, Codex or Aider installed and set up, an API key, or a local model

```bash
sudo pacman -S --needed nodejs npm git bubblewrap base-devel python
npm install
npm start
```

To add it to your application menu and desktop:

```bash
npm run install-app
```

The app runs from this folder, so run that command again after updating.
