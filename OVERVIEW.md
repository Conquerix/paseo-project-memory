Project Memory gives every Paseo project a structured, human-readable Markdown wiki that stays separate from per-chat Personas and Project Instructions. Works identically for non-coding projects, single-repo projects, and multi-repo directories.

## How it works

Each Paseo project gets a dedicated wiki stored in plain Markdown with YAML frontmatter under `$PASEO_HOME/plugin-data/paseo-project-memory/projects/<projectId>/`, indexed locally with SQLite FTS5 (`node:sqlite`) for fast keyword search and backlinks.

- **Always-loaded Core Brief (`HOME.md`)**: Injected at session start within a configurable line budget, including an automatically maintained Wiki Map linking to every active page.
- **Structured wiki sections**: `concepts`, `decisions`, `entities`, `workflows`, `questions`, `episodes`, plus custom sections per project.
- **Project Instructions vs. Personas**: Project Instructions (`INSTRUCTIONS.md`) define project rules and domain context for every chat in that project. Global Personas control thinking style and voice and can be selected per project or switched per chat from the composer.
- **Semi-automatic learning and Risk Inbox**: Agents can read, reload, and propose wiki updates during chats via `wiki_*` tools (`wiki_get_context` plus read/search/propose tools), and an idle/end-of-chat background extractor captures missed insights. Low-risk additions apply automatically (with 1-click Undo in Recent Activity); high-risk changes (`HOME.md`, `INSTRUCTIONS.md`, pinned pages, decisions, large rewrites, contradictions, retirements, and potential secrets) wait in the Memory Inbox for approval or inline editing.
- **Interactive Wiki Browser**: Renders `[[section/slug]]` and `[[section/slug|Label]]` links as clickable page titles inside wiki pages and `HOME.md`, paired with a navigable `HOME.md` Wiki Map and FTS5 search.
- **ACP Context Bridge**: Delivers Active Persona, Project Instructions, `HOME.md`, and Wiki Guidelines cleanly to ACP providers where Paseo does not natively forward system prompts (such as Mistral Vibe `vibe-acp`, Copilot, and custom `"extends": "acp"` providers) via an `agent.open.before` `launchWrap` bridge without cluttering chat timelines.
- **Scheduled Curator**: Per-project schedules run periodic maintenance passes to detect git file drift across single or nested repositories, flag stale pages, merge duplicates, promote episode patterns, and enforce the `HOME.md` budget.

## Setup and requirements

Requires Paseo 0.19.1 or later with plugins enabled on the host. Background extraction and scheduled curation run via Paseo's already configured agent providers and models, which can be selected globally in plugin settings or overridden per project.

## Data and permissions

All wiki pages, instructions, personas, inbox queues, and search indexes stay on the Paseo daemon host. Project prompts, conversation snippets sent for extraction, and curator audit packets are sent to the configured Paseo model provider.
