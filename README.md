# Project Memory (`paseo-project-memory`)

A Paseo plugin that equips every native Paseo Project (coding or non-coding, mono-repo or multi-repo) with a structured, human-readable Markdown Wiki, per-project Instructions, reusable per-chat Personas, a risk-evaluated Memory Inbox, an ACP Context Bridge, and a scheduled Wiki Curator.

## Installation

### From GitHub (Paseo CLI)

```bash
paseo plugin install git:Conquerix/paseo-project-memory
# or pin v1.0.0:
paseo plugin install git:Conquerix/paseo-project-memory --ref v1.0.0
```

### From a Local Directory (Development)

```bash
git clone https://github.com/Conquerix/paseo-project-memory.git
cd paseo-project-memory
npm install
npm run typecheck
npm test

paseo plugin install /path/to/paseo-project-memory
paseo plugin reload paseo-project-memory
paseo plugin logs paseo-project-memory
```

Requires Paseo `>=0.19.1` with plugins enabled.

## Architecture

- **Storage (`$PASEO_HOME/plugin-data/paseo-project-memory/`)**:
  - `personas/*.md` — Global reusable Personas (Markdown + YAML frontmatter).
  - `projects/<projectId>/INSTRUCTIONS.md` — Per-project standing instructions, separate from Personas.
  - `projects/<projectId>/wiki/HOME.md` — Always-injected Core Brief with an auto-maintained `[[section/slug]]` Wiki Map.
  - `projects/<projectId>/wiki/{concepts,decisions,entities,workflows,questions,episodes}/*.md` — Structured wiki pages with bi-temporal YAML frontmatter (`kind`, `status`, `pinned`, `confidence`, `refs`, `valid_from`, `last_verified_at`, `superseded_by`, `sources`).
  - `projects/<projectId>/inbox/{queue,history}.json` — High-risk approval queue and undoable audit log.
  - `projects/<projectId>/index.sqlite` — Disposable local SQLite FTS5 (`bm25`) and backlink index via Node's built-in `node:sqlite` (rebuildable anytime from Markdown files).
- **Per-Project Instructions & Personas**:
  - Edit `INSTRUCTIONS.md` from three places: **Memory Inbox → Projects** tab, **Workspace Panel → Instructions** tab (or the **Project Instructions** button in `HOME.md`), and the `/instructions` composer slash command.
  - Manage global Personas in **Memory Inbox → Personas**, set project defaults, or switch/override per chat from the composer **Persona** control (alongside the off-the-record **Memory** capture toggle).
- **Interactive Wiki Browser**:
  - Renders `[[section/slug]]` and `[[section/slug|Label]]` links as clickable resolved page titles (`<WikiMarkdown>`) while preserving literal code blocks and inline code spans.
  - Displays `HOME.md` overview prose above an interactive section-grouped **Wiki Map** with kind/pinned/drift badges, backlinks, cited files, diff review, and FTS5 search.
- **Semi-Automatic Capture & Risk Gate**:
  - During chat: 9 native agent tools (`wiki_get_context`, `wiki_list`, `wiki_search`, `wiki_read`, `wiki_propose_create`, `wiki_propose_update`, `wiki_propose_supersede`, `wiki_propose_retire`, `wiki_propose_home_update`).
  - End of turn / chat: debounced background extraction via Paseo's configured models (`agent.turn.after`, `agent.close.after`, `agent.archive.after`).
  - Risk gate (`strict`, `balanced`, `relaxed`): auto-applies low-risk updates with 1-click Undo; holds high-risk edits (`HOME.md`, `INSTRUCTIONS.md`, pinned pages, decisions, >40% rewrites, contradictions, retirements, potential secrets) in the Memory Inbox for **Approve**, **Edit & Approve**, or **Reject**.
- **ACP Context Bridge (`agent.open.before` `launchWrap`)**:
  - Automatically delivers Active Persona, Project Instructions, `HOME.md`, and Wiki Guidelines to ACP providers where Paseo does not forward `appendSystemPrompt` (built-in `copilot`, custom `"extends": "acp"` providers like `mistral-vibe` / `vibe-acp`, plus optional user-listed IDs in settings).
  - Supports mid-session updates on Persona/Instruction changes and `wiki_get_context` live reloads without polluting Paseo chat timelines, while embedding background JSON-only directives directly into background prompts.
- **Scheduled Curator**:
  - Per-project cadence (`every_6h`, `every_12h`, `daily`, `weekly`, `custom_cron`) + manual trigger.
  - Checks git drift across root or nested multi-repo directories, flags stale pages, consolidates duplicates, promotes insights from `episodes/`, and checks `HOME.md` line budget.

## License

MIT — see [LICENSE](./LICENSE).
