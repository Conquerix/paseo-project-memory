# Project Memory (`paseo-project-memory`)

A Paseo plugin that equips every native Paseo Project (coding or non-coding, mono-repo or multi-repo) with a structured, human-readable Markdown Wiki, per-project Instructions, reusable per-chat Personas, a risk-evaluated Memory Inbox, an ACP Context Bridge, and a scheduled Wiki Curator.

## Installation

### From GitHub (Paseo CLI)

```bash
paseo plugin install git:Conquerix/paseo-project-memory
# or pin v1.2.0:
paseo plugin install git:Conquerix/paseo-project-memory --ref v1.2.0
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
  - `projects/<projectId>/wiki/HOME.md` — Always-injected present-tense current-state Core Brief synthesized holistically from curated pages, paired with a deterministic `[[section/slug]]` Wiki Map (excluding `episodes/`), delta rejection, handwritten-map stripping, and a 1-click **Rebuild HOME.md** button.
  - `projects/<projectId>/wiki/{concepts,decisions,entities,workflows,questions,episodes,personal}/*.md` — Canonical section blueprint pages with bi-temporal YAML frontmatter (`kind`, `status`, `pinned`, `confidence`, `refs`, `valid_from`, `last_verified_at`, `superseded_by`, `sources` with optional `fromSeq`/`toSeq` turn provenance) and deterministic body normalization (no duplicate leading `# Title` H1, no `<span>` HTML, single-dated episode slugs). `episodes` and `personal` stay strictly local when Team Wiki Sync is enabled.
  - `projects/<projectId>/inbox/{queue,history}.json` — High-risk approval queue (including team sync conflict cards) and undoable audit log.
  - `projects/<projectId>/index.sqlite` — Disposable local SQLite FTS5 (`bm25`) and backlink index via Node's built-in `node:sqlite` (rebuildable anytime from Markdown files).
  - `projects/<projectId>/history.sqlite` — Deterministic verbatim chat history archive (`node:sqlite` + FTS5, zero LLM cost), incrementally indexed per session so agents can recall exact commands, errors, and reasoning alongside distilled wiki pages.
- **Per-Project Instructions & Personas**:
  - Edit `INSTRUCTIONS.md` from three places: **Memory Inbox → Projects** tab, **Workspace Panel → Instructions** tab (or the **Project Instructions** button in `HOME.md`), and the `/instructions` composer slash command.
  - Manage global Personas in **Memory Inbox → Personas**, set project defaults, or switch/override per chat from the composer **Persona** control (alongside the off-the-record **Memory** capture toggle).
- **Interactive Wiki Browser**:
  - Renders `[[section/slug]]` and `[[section/slug|Label]]` links as clickable resolved page titles (`<WikiMarkdown>`) while preserving literal code blocks and inline code spans.
  - Displays `HOME.md` overview prose above an interactive section-grouped **Wiki Map** (`· local` badges on `episodes` and `personal`) with kind/pinned/drift badges, backlinks, cited files, exact `fromSeq..toSeq` provenance chips, diff review, and FTS5 search.
- **Agent-First Retrieval & Semi-Automatic Capture**:
  - During chat: 9 wiki tools (`wiki_get_context`, `wiki_list`, `wiki_search` with `oneline: true` compact `lines` mode & recovery hints, `wiki_read`, `wiki_propose_create`, `wiki_propose_update`, `wiki_propose_supersede`, `wiki_propose_retire`, `wiki_propose_home_update`) plus 5 verbatim history tools (`history_recall`, `history_get`, `history_sessions`, `history_scan`, `history_sketch`).
  - End of turn / chat: two-stage context-rich background extraction (`Triage → Full-Body Synthesis → Holistic HOME.md Refresh`) via Paseo's configured models (`agent.turn.after`, `agent.close.after`, `agent.archive.after`), maintaining **one living episode per session** updated in place (`episodeKey` tracked in `watermarks.json`).
  - Risk gate (`strict`, `balanced`, `relaxed`, `full_auto`): auto-applies low-risk updates with 1-click Undo; `balanced` holds `HOME.md`, `INSTRUCTIONS.md`, pinned pages, decisions, >40% rewrites, contradictions, retirements, and potential secrets in the Memory Inbox, while `full_auto` applies all wiki writes immediately (gating only potential secrets and `INSTRUCTIONS.md`).
- **Team Wiki Git Sync & Fail-Closed Secrets Gate**:
  - Configure a dedicated Git repo URL per project (`Policy & Sync`) to sync curated wiki pages (`HOME.md`, optional `INSTRUCTIONS.md`, and shared sections) automatically on startup, periodically, and after curated edits directly with `main` via an isolated `sync-repo/` mirror.
  - Deterministically regenerates `HOME.md` Wiki Maps per peer, 3-way merges non-overlapping edits cleanly with `git merge-file`, and surfaces overlapping edits as Memory Inbox conflict cards without wedging Git.
  - Runs a built-in zero-dependency fail-closed secret scanner on every outgoing file (blocking PEM keys, API tokens, credential URLs, high-entropy secrets, and staged blobs before `git commit` with masked excerpts and per-finding allowlist fingerprints) while stripping local paths and turn/session IDs on export.
- **ACP Context Bridge (`agent.open.before` `launchWrap`)**:
  - Automatically delivers Active Persona, Project Instructions, `HOME.md`, and Wiki Guidelines to ACP providers where Paseo does not forward `appendSystemPrompt` (built-in `copilot`, custom `"extends": "acp"` providers like `mistral-vibe` / `vibe-acp`, plus optional user-listed IDs in settings).
  - Supports mid-session updates on Persona/Instruction changes and `wiki_get_context` live reloads without polluting Paseo chat timelines, while embedding background JSON-only directives directly into background prompts.
- **Scheduled Curator & Structural Restructure**:
  - Per-project cadence (`every_6h`, `every_12h`, `daily`, `weekly`, `custom_cron`) + manual **Run Curator Now** (`audit`) and **Restructure & Audit Wiki** (`restructure`) modes.
  - Combines a deterministic structural auditor (broken `[[wikilinks]]`, duplicate topic/episode clusters, weak blueprint headings, raw HTML, changelog phrasing, resolved active `questions/`, double-dated episodes, malformed `HOME.md`) with full-body page review, git drift detection, staleness checks, and holistic `HOME.md` rebuilds.

## License

MIT — see [LICENSE](./LICENSE).
