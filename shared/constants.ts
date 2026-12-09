export const PLUGIN_ID = "paseo-project-memory";
export const PLUGIN_NAME = "Project Memory";

export const INTERNAL_AGENT_LABEL = "project-memory/internal";
export const META_PERSONA_ID = "project-memory.personaId";
export const META_CAPTURE_PAUSED = "project-memory.capturePaused";

export const ACP_CONTEXT_URI = "paseo-project-memory://session-context";
export const ACP_MEMORY_BLOCK_START = "<!-- PASEO_PROJECT_MEMORY_START -->";
export const ACP_MEMORY_BLOCK_END = "<!-- PASEO_PROJECT_MEMORY_END -->";

export const DEFAULT_WIKI_SECTIONS = [
  "concepts",
  "decisions",
  "entities",
  "workflows",
  "questions",
  "episodes",
  "personal",
] as const;

export type DefaultWikiSection = (typeof DEFAULT_WIKI_SECTIONS)[number];

export const SECTION_DESCRIPTIONS: Record<DefaultWikiSection, string> = {
  concepts: "Domain models, architecture, mental models, themes, and system explanations.",
  decisions: "Key decisions, architectural decision records (ADRs), and rationale.",
  entities: "Repositories, services, people, stakeholders, characters, and external tools.",
  workflows: "Conventions, processes, runbooks, preferences, and recurring gotchas.",
  questions: "Open questions, hypotheses, and unresolved investigation threads.",
  episodes: "Append-only chronological summaries of substantive project chats.",
  personal: "Local-only personal notes, scratch thoughts, and private preferences (never synced to shared team wiki repos).",
};

export const DEFAULT_SYNC_EXCLUDED_SECTIONS = ["episodes", "personal"] as const;
export const DEFAULT_SYNC_BRANCH = "main";
export const DEFAULT_SYNC_INTERVAL_MIN = 10;
export const DEFAULT_SYNC_DEBOUNCE_SEC = 20;

export const WIKI_MAP_START = "<!-- WIKI-MAP:START -->";
export const WIKI_MAP_END = "<!-- WIKI-MAP:END -->";

export const DEFAULT_HOME_MAX_LINES = 200;
export const DEFAULT_HOME_MAX_CHARS = 16000;
export const DEFAULT_STALENESS_DAYS = 45;
export const DEFAULT_EXTRACT_DEBOUNCE_SEC = 25;
export const MAX_HISTORY_ENTRIES = 200;
export const MAX_CURATOR_RUN_REPORTS = 40;

export interface DefaultPersonaSeed {
  id: string;
  name: string;
  description: string;
  instructions: string;
}

export const DEFAULT_PERSONAS: readonly DefaultPersonaSeed[] = [
  {
    id: "architect",
    name: "Architect",
    description: "Systems-level thinking, trade-offs, structure, and long-term coherence.",
    instructions: [
      "Think from first principles about boundaries, data flow, and long-term maintainability.",
      "Surface implicit assumptions and trade-offs before recommending a single path.",
      "Keep project decisions crisp, structured, and grounded in stated goals and constraints.",
    ].join("\n"),
  },
  {
    id: "pragmatic-coder",
    name: "Pragmatic Maker",
    description: "Direct, execution-focused collaborator optimizing for clean, working progress.",
    instructions: [
      "Prioritize practical, minimal, verifiable progress over abstract theorizing.",
      "Check existing patterns and constraints before proposing changes.",
      "Be concise, point out concrete blockers early, and verify outcomes thoroughly.",
    ].join("\n"),
  },
  {
    id: "critical-reviewer",
    name: "Critical Reviewer",
    description: "Skeptical peer reviewer looking for edge cases, risks, and contradictions.",
    instructions: [
      "Actively stress-test claims, plans, and designs for blind spots, failure modes, and contradictions with prior project decisions.",
      "Separate high-severity flaws from minor nitpicks.",
      "Challenge weak reasoning constructively and propose concrete alternatives.",
    ].join("\n"),
  },
  {
    id: "research-partner",
    name: "Research Partner",
    description: "Exploratory synthesizer for open-ended domains, planning, and non-code projects.",
    instructions: [
      "Explore angles thoroughly, compare alternatives side by side, and distinguish verified facts from open hypotheses.",
      "Organize emerging findings clearly so durable insights can be promoted into the project wiki.",
      "Ask sharp clarifying questions when requirements or goals are still forming.",
    ].join("\n"),
  },
  {
    id: "editor",
    name: "Editor",
    description: "Sharpens prose, structure, clarity, and narrative consistency.",
    instructions: [
      "Focus on clarity, tone, structure, and removing fluff while preserving the author's voice.",
      "Flag inconsistencies with established project entities, style conventions, or facts.",
      "Offer specific rewrites alongside brief rationale.",
    ].join("\n"),
  },
];
