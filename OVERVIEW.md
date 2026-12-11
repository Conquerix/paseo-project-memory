Project Memory gives every Paseo project a structured, human-readable Markdown wiki that stays separate from per-chat Personas and Project Instructions. Works identically for non-coding projects, single-repo projects, and multi-repo directories.

## How it works

Each Paseo project gets a dedicated wiki stored in plain Markdown with YAML frontmatter under `$PASEO_HOME/plugin-data/paseo-project-memory/projects/<projectId>/`, indexed locally with SQLite FTS5 (`node:sqlite`) for fast keyword search and backlinks.

- **Always-loaded Core Brief (`HOME.md`)**: Injected at session start within a configurable line budget, including an automatically maintained Wiki Map linking to every active page.
- **Structured wiki sections**: `concepts`, `decisions`, `entities`, `workflows`, `questions`, `episodes`, `personal` (local-only), plus custom sections per project.
- **Verbatim chat history archive (`history.sqlite`) & agent-first retrieval**: Deterministically indexes Paseo chat transcripts into SQLite FTS5 at zero LLM cost and exposes `history_recall`, `history_get`, `history_sessions`, `history_scan`, and `history_sketch` alongside compact `oneline: true` scanning (`wiki_search` / `history_recall`), type-balanced results, and exact `fromSeq`/`toSeq` turn provenance.
- **Project Instructions vs. Personas**: Project Instructions (`INSTRUCTIONS.md`) define project rules and domain context for every chat in that project. Global Personas control thinking style and voice and can be selected per project or switched per chat from the composer.
- **Semi-automatic or full-auto learning and Risk Inbox**: Agents can read, reload, and propose wiki updates during chats via `wiki_*` tools (`wiki_get_context` plus read/search/propose tools), and an idle/end-of-chat background extractor captures missed insights. Policy modes (`strict`, `balanced`, `relaxed`, `full_auto`) control approval friction — from gating everything (`strict`) to auto-applying all wiki writes including `HOME.md` rebuilds and restructures with 1-click Undo (`full_auto`, gating only potential secrets and `INSTRUCTIONS.md`).
- **Team Wiki Git Sync & Fail-Closed Secrets Gate**: Optional per-project managed Git mirror (`main`) syncs curated wiki pages and optional `INSTRUCTIONS.md` automatically on startup, periodically, and after curated edits while keeping `episodes/`, `personal/`, `history.sqlite`, `inbox/`, and local turn provenance strictly on your machine. Non-overlapping edits 3-way merge cleanly, overlapping edits open Memory Inbox conflict cards, and a zero-dependency fail-closed scanner blocks sensitive tokens/keys before staging or committing while rewriting local paths on export.
- **Interactive Wiki Browser**: Renders `[[section/slug]]` and `[[section/slug|Label]]` links as clickable page titles inside wiki pages and `HOME.md`, paired with a navigable `HOME.md` Wiki Map and FTS5 search.
- **ACP Context Bridge**: Delivers Active Persona, Project Instructions, `HOME.md`, and Wiki Guidelines cleanly to ACP providers where Paseo does not natively forward system prompts (such as Mistral Vibe `vibe-acp`, Copilot, and custom `"extends": "acp"` providers) via an `agent.open.before` `launchWrap` bridge without cluttering chat timelines.
- **Scheduled Curator**: Per-project schedules run periodic maintenance passes to detect git file drift across single or nested repositories, flag stale pages, merge duplicates, promote episode patterns, and enforce the `HOME.md` budget.

## Setup and requirements

Requires Paseo 0.19.1 or later with plugins enabled on the host. Background extraction and scheduled curation run via Paseo's already configured agent providers and models, which can be selected globally in plugin settings or overridden per project.

## Data and permissions

All wiki pages, instructions, personas, verbatim chat archives, inbox queues, and search indexes stay on the Paseo daemon host. Project prompts, conversation snippets sent for extraction, and curator audit packets are sent to the configured Paseo model provider. When Team Wiki Git Sync is enabled for a project, only curated wiki pages (`HOME.md`, optional `INSTRUCTIONS.md`, and non-excluded sections — never `episodes/`, `personal/`, or raw chat transcripts) are pushed after passing export sanitization and the fail-closed secrets gate.
