import { computeChangeRatio } from "../shared/diff.js";
import type {
  ConfidenceLevel,
  MutationAction,
  RiskLevel,
  RiskPolicyMode,
  WikiFrontmatter,
} from "../shared/schemas.js";

export interface RiskEvaluationInput {
  riskMode: RiskPolicyMode;
  action: MutationAction;
  targetPath: string;
  beforeRaw: string | null;
  afterRaw: string;
  existingFrontmatter: WikiFrontmatter | null;
  proposedKind?: WikiFrontmatter["kind"];
  confidence?: ConfidenceLevel;
  contradictionDetected?: boolean;
  mergeSourceCount?: number;
}

export interface RiskEvaluationResult {
  risk: RiskLevel;
  reasons: string[];
}

const SECRET_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: "OpenAI / API key prefix (sk-)", regex: /\bsk-[A-Za-z0-9_-]{16,}\b/ },
  { label: "GitHub token", regex: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { label: "GitHub fine-grained PAT", regex: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { label: "AWS Access Key ID", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: "Private key block", regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { label: "Bearer token", regex: /\bBearer\s+[A-Za-z0-9._-]{24,}\b/ },
  { label: "Slack token", regex: /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/ },
  {
    label: "Inline secret assignment",
    regex: /\b(?:api_key|apiKey|secret|token|password|private_key)\s*[:=]\s*["']?[A-Za-z0-9/+_.-]{16,}["']?/i,
  },
];

export function detectPotentialSecrets(text: string): string[] {
  const matches: string[] = [];
  for (const { label, regex } of SECRET_PATTERNS) {
    if (regex.test(text)) {
      matches.push(`Possible secret detected (${label})`);
    }
  }
  return matches;
}

export function evaluateMutationRisk(input: RiskEvaluationInput): RiskEvaluationResult {
  const reasons: string[] = [];

  const secretHits = detectPotentialSecrets(input.afterRaw);
  if (secretHits.length > 0) {
    reasons.push(...secretHits);
  }

  if (input.riskMode === "strict") {
    reasons.push("Strict project policy requires manual approval for all memory changes");
    return { risk: "high", reasons };
  }

  const normalizedTarget = input.targetPath.trim();
  const isHome = normalizedTarget === "HOME.md" || input.action === "update_home";
  const isInstructions =
    normalizedTarget === "INSTRUCTIONS.md" || input.action === "update_instructions";

  if (isInstructions) {
    reasons.push("Modifies Project Instructions (INSTRUCTIONS.md)");
  }

  if (input.existingFrontmatter?.pinned) {
    reasons.push("Modifies a pinned wiki page");
  }

  if (input.action === "supersede") {
    reasons.push("Supersedes an existing wiki page");
  } else if (input.action === "retire") {
    reasons.push("Archives / retires an existing wiki page");
  } else if (input.action === "merge" || (input.mergeSourceCount ?? 0) > 1) {
    reasons.push("Merges multiple wiki pages");
  }

  if (input.contradictionDetected) {
    reasons.push("Potentially contradicts existing project memory");
  }

  if (input.riskMode === "balanced") {
    if (isHome) {
      reasons.push("Modifies always-loaded Core Brief (HOME.md)");
    }

    if (
      input.action === "update" &&
      input.existingFrontmatter &&
      (input.existingFrontmatter.section === "decisions" ||
        input.existingFrontmatter.kind === "decision" ||
        input.existingFrontmatter.kind === "constraint")
    ) {
      reasons.push("Modifies an architectural decision or project constraint");
    }

    if (input.confidence === "low") {
      reasons.push("Low-confidence / speculative extraction");
    }

    if (input.beforeRaw !== null && input.action === "update") {
      const ratio = computeChangeRatio(input.beforeRaw, input.afterRaw);
      if (ratio > 0.4) {
        reasons.push(`Large rewrite (${Math.round(ratio * 100)}% of existing page changed)`);
      }
    }
  }

  return {
    risk: reasons.length > 0 ? "high" : "low",
    reasons,
  };
}
