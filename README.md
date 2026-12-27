# Ava Supernova IDE

**Good AI coding help usually means another subscription, and a tool that forgets you between sessions.** Ava is free, works with your own key, and remembers you and your projects. This is her own desktop app, and it can work your whole computer, not just your code.

A desktop application built with **Tauri v2** (Rust), **React 19**, and a **Node.js engine** running `@ava/core` locally. The full agent — 80+ tools, 6 modes, a Brainstorm room, 24 specialist personas, local memory — with no browser and no VS Code required. And because it owns its whole stack, the IDE does the one thing the extension can't: **drive your entire machine.**

> **Available Q1 2027.** Free and open source. Your keys. Your machine. Your work.
>
> **Local-only.** The engine runs on your machine and your data stays there. Nothing is synced to a cloud.

---

## What it is

- **A real IDE** — activity bar, file explorer, workspace search, git panel, editor area, terminal, and a bottom panel (Terminal · Ava CLI · Problems · Output · Debug Console).
- **Ava, native** — not a sidebar bolted onto someone else's editor. The agent is the centre of gravity.
- **Runs on your machine** — a Node.js engine runs `@ava/core` locally with the full toolkit, personas, and memory, on your own provider keys or a local model. No account, no sign-in — free and open source.
- **Your own local models** — Settings finds Ollama, LM Studio and other model servers running on your computer and adds them in a click; each model shows what it can do, a Test button shows its speed, and your local models sit first in the model picker. Pictures given to a local model never leave your computer.
- **Shares everything with the extension** — keys live in the operating system's keychain and everything about you (profile, personality, settings) in `~/.ava`, so the IDE and the VS Code extension know the same you. Enter a key once; both have it.
- **Owns desktop automation** — the standout capability that only a native app can offer (below).

---

## Desktop automation — Ava's hands

The IDE can operate your computer, not just your codebase. It's **opt-in, permissioned, and gated to Desktop mode** — Ava can't touch it from any other mode.

- **Native control (no screenshots needed)** — reads the OS accessibility tree (Windows UIA) and acts through it: list windows and elements, focus a window, click an element by name, type, press keys, launch apps.
- **Browser control** — drives a real Chromium window via Playwright: navigate, snapshot the DOM, click, type.
- **A real permission model** — choose the access level (view-only → navigate → full) and how often Ava confirms (every action / first per app / per session). Dangerous actions can be blocked outright, with step caps and inactivity timeouts.

Built on Rust (`enigo` for input, `uiautomation` for the UIA tree) behind Tauri's invoke bridge — so the automation is native and fast, and the agent never has to guess at pixels.

---

## Workspace

The areas in the sidebar, each with its own sub-pages:

| Area | What's inside |
|---|---|
| **Command Centre** | Your daily overview — weather, news (including what is new in Ava Supernova), tasks, journal, learning, memory, latest release |
| **Chat** | Talk, build, create — the full agent, all 6 modes, fleet + model pickers. Times carry the date ("15:00 30 Nov"), and a reopened chat keeps them. Long chats are summarised once and stay that way; huge tool results keep their start and end, with the full output saved for Ava; the context bar shows the provider's real count |
| **Planner** | Tasks, journal, learning. Your project's tasks and your own are two lists; an approved plan becomes a task tree for the project, and Ava asks before she adds a task or ticks a step |
| **Library** | Courses, generated assets, documents — with folders, packs planned with Ava, and downloads ready for your game engine or a store. Ava sees all of it from every mode, names what she makes, and renames anything you ask |
| **Health & Nutrition** | Exercise and recipe catalogues (with Warm-up and Cool-down filters, and shelves: recipes by 30-minute, budget and freezer-friendly; exercises by body part, no equipment, beginner-friendly and Sweat it out), plans where every training day opens with a warm-up and closes with a cool-down (no equipment needed for either), kit you haven't listed shown as "Needs …" with one tap to add it, a profile that covers your home cooking, two goals, areas to work on and exercises you enjoy or hate, plans checked against your allergies, diet, injuries and kit however you build them, ready-made plans ordered to suit you and placed session by session, your plan calendar and past plans, and Ava herself |
| **Creative Studio** | Images, video and voiceovers, plus logos, icons and other 2D work made in GIMP (several logo ideas to pick from, then the whole set with SVGs and favicons; buttons, panels and whole screens for games, apps and websites, with every state and size, border numbers for your engine and a design file to build from; editable effects, groups and masks, vector shapes, pixel art and sprite sheets, finals from PNG to ICO, PSD, SVG and PDF) and 3D models built in Blender on your machine (brief first, starting with what you want to see in your own words, with real pictures Ava finds and every build measured against it; every side looked at and checked, pivots, collision and LODs for games, versions to choose from, your own art to build with, props that move with one Unreal file holding every clip, characters that move (walks, gestures, Kimodo clips brought in and tuned, a staff or sword held in the hand, each animation with its own brief, Quinn or Manny standing in until the body is built; a work in progress), Blender's own manual inside Ava and knowledge packs on rigs, animation, modelling and more, every fact tried in Blender, every step saved; a Talk / Build switch to plan before anything is made), and brand kits linked to your projects — images, painted icons, video and voice on your own Qwen or MiniMax key, whichever you choose, with a rough cost shown and hundreds of voices to listen to first; logos, drawn icons, GIMP, Blender and background removal on your machine, free |
| **Profile** | What Ava knows about you — your training, eating, courses and projects, each line exactly as she sees it, with a switch to keep any of them to its own room; your name, picture and body basics |
| **Memory** | Everything Ava knows, to edit or forget: the core page, facts, open threads, days, and what's waiting for your yes |
| **Usage & History** | A timeline of what you've spent over any period, money and tokens side by side, by model, room and mode, with a CSV export; your conversations; the audit log |
| **Connections** | Your MCP servers — suggested ones (including Unreal Engine 5.8 and 5.9, inside the editor on your computer, a tab per version on the card; in 5.9, chat with Ava in Unreal's own Assistant panel, with the same model menu sections as here; a new chat there picks up your latest chat here on the same project), your own, or Ava finds them; each tool asks before it runs, until you choose Always |
| **Settings** | Keys, preferences, personalisation, and model profiles (temperature and answer length per model and per fleet, your own fleets included), and your own fleets |
| **Help** | Support, releases, roadmap |

---

## The agent

Same engine as the CLI and the VS Code extension — so everything you learn in one surface carries to the others.

- **6 modes** — Code (`>>`), Plan (`::`), Chat (`..`), Teach (`??`), Security (`!!`), Write (`<<`). Brainstorming has its own room in the sidebar.
- **24 specialist personas** — complex tasks activate an internal team (Scout → Architect → Verifier → Sequencer → Challenger → Builder for code); simple tasks go direct.
- **Three fleets** — **Maestro** (Qwen — Qwen 3.8 Flash coordinates, Qwen 3.7 Plus builds, Qwen 4 Max plans; needs a Qwen key), **Supernova** (DeepSeek V4.1 Flash coordinates and builds, Qwen 3.8 Flash handles images; needs DeepSeek + Qwen keys) and **Aurora** (every model from Mistral, a European lab — Large 4 coordinates and builds, Small 4 handles chat; needs a Mistral key). Or pick any single model your keys reach.
- **Your own fleets** — build a fleet from any models you have, your keys, your local models or both, in Settings → Models → Your fleets: four seats (Coordinator, Builder, Vision, Quick), any one kind of task sent to a model of its own under Advanced, checked as you build it. All-cloud fleets sit with the built-in ones; a fleet with a local model sits in the Local section. Shared with the extension, the terminal and Ava in Unreal. Share one with **Copy as text**, and add one someone shared with **Import a fleet**, which shows what it needs before you add it. Browse fleets other people have shared, or share your own, on the website's [Community Fleets](https://avasupernova.com/community-fleets) tab; each one is reviewed before it appears.
- **80+ tools**, including the IDE-only desktop- and browser-automation tools described above, plus any MCP servers you connect.
- **Knowledge packs** — toggle domain expertise on/off in the chat bar; the system prompt rebuilds live, no restart.
- **20 languages, live** — the whole interface translates, not just the chat, and switches the moment you change language — no restart, and Ava's replies follow too. Courses, curated health plans, recipes, exercises and release notes arrive in your language, and what Ava saves for you (tasks, plans, memories) is written in it. Pick your language right from the welcome flow. Dates format the way your language writes them.
- **Memory you can read and edit** — a core page about you, facts, open threads and what happened each day, in plain files on your computer. What you say is kept; what she only noticed waits for your yes.
- **Talk or Build** — a switch next to Send. On Talk she reads and researches but changes nothing; on Build she's free to make it. Learning has a Talk | Learn switch and Health & Nutrition a Talk | Plan one: on Talk you can ask anything, and your lessons, courses and plans stay as they are.
- **Lessons that let you think** — one step at a time, with a second go and a hint before the answer, Ask Ava on every step, and a short warm-up on what is worth another look.
- **Honesty gate** — completion/state claims are checked against the verifying tools run that turn; an unbacked claim is flagged rather than stated as fact. Always on, no off-switch.
- **Help when you need it** — our [Discord](https://discord.gg/bbtnKMW4rf) for questions, bugs and ideas, or email [support@avasupernova.com](mailto:support@avasupernova.com).

---

## Architecture

```
Tauri v2 (Rust)
├── React 19 + Vite 7 (frontend)
│   ├── App.tsx            — layout, routing, state
│   ├── components/        — Sidebar, EditorArea, ActivityBar, BottomPanel, StatusBar, TitleBar …
│   └── lib/
│       ├── usage-ledger.ts — reads the usage timeline from ~/.ava/usage
│       └── sidecar.ts     — Node.js engine manager (NDJSON protocol)
├── sidecar/               — @ava/core agent runner
└── src-tauri/             — Rust backend (windowing, shell, desktop automation via enigo + uiautomation)
```

## Development

```bash
# From the monorepo root
pnpm install
pnpm --filter @ava/core run build

# Start the IDE in dev mode
cd packages/ide
pnpm tauri dev
```

**Requires:**
- **Rust toolchain** (rustup)
- **Node.js** 20+
- **pnpm** 10+

## Tech stack

- **Tauri v2** — Rust backend, native WebView frontend
- **React 19** + **Vite 7** — UI and dev server
- **@ava/core** — the agent engine (tools, personas, memory, providers)
- **Catppuccin Mocha** — dark theme palette

---

## Links

- [Website](https://avasupernova.com)
- [VS Code Extension](https://marketplace.visualstudio.com/items?itemName=augmentedvalueacceleration.ava-supernova)
- [GitHub](https://github.com/AugmentedValueAcceleration/ava-supernova)
- [Release Notes](https://avasupernova.com/releases)
- [Support Ava](https://avasupernova.com/support-ava) — Ava is free and kept that way by donations

## License

[Apache License 2.0](https://github.com/AugmentedValueAcceleration/ava-supernova/blob/production/LICENSE) — Copyright 2026 Augmented Value Acceleration
