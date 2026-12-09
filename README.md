# Project Memory (`paseo-project-memory`)

A Paseo plugin that equips every native Paseo Project (coding or non-coding, mono-repo or multi-repo) with a structured, human-readable Markdown Wiki, per-project Instructions, reusable per-chat Personas, a risk-evaluated Memory Inbox, and a scheduled Wiki Curator.

## Architecture

- **Storage (`$PASEO_HOME/plugin-data/paseo-project-memory/`)**:
  - `personas/*.md` — Global reusable Personas (Markdown + YAML frontmatter).
  - `projects/<projectId>/INSTRUCTIONS.md` — Per-project standing instructions, separate from Personas.
  - `projects/<projectId>/wiki/HOME.md` — Always-injected Core Brief with an auto-maintained `[[section/slug]]` Wiki Map.
  - `projects/<projectId>/wiki/{concepts,decisions,entities,workflows,questions,episodes}/*.md` — Structured wiki pages with bi-temporal YAML frontmatter (`kind`, `status`, `pinned`, `confidence`, `refs`, `valid_from`, `last_verified_at`, `superseded_by`, `sources`).
  - `projects/<projectId>/inbox/{queue,history}.json` — High-risk approval queue and undoable audit log.
  - `projects/<projectId>/index.sqlite` — Disposable local SQLite FTS5 (`bm25`) and backlink index (rebuildable anytime from Markdown files).
- **Semi-Automatic Capture & Risk Gate**:
  - During chat: native agent tools (`wiki_list`, `wiki_search`, `wiki_read`, `wiki_propose_create`, `wiki_propose_update`, `wiki_propose_supersede`, `wiki_propose_retire`, `wiki_propose_home_update`).
  - End of turn / chat: debounced background extraction via Paseo's configured models (`agent.turn.after`, `agent.close.after`, `agent.archive.after`).
  - Risk gate (`strict`, `balanced`, `relaxed`): auto-applies low-risk updates with 1-click Undo; holds high-risk edits (`HOME.md`, `INSTRUCTIONS.md`, pinned pages, decisions, >40% rewrites, contradictions, retirements, potential secrets) in the Memory Inbox for **Approve**, **Edit & Approve**, or **Reject**.
- **Scheduled Curator**:
  - Per-project cadence (`every_6h`, `every_12h`, `daily`, `weekly`, `custom_cron`) + manual trigger.
  - Checks git drift across root or nested multi-repo directories, flags stale pages, consolidates duplicates, promotes insights from `episodes/`, and checks `HOME.md` line budget.

## Development & Local Install

```bash
npm install
npm run typecheck
npm test

paseo plugin install /path/to/paseo-project-memory
paseo plugin reload paseo-project-memory
paseo plugin logs paseo-project-memory
```
