import { computeChangeRatio } from "../shared/diff.js";
import type {
  ConfidenceLevel,
  MutationAction,
  RiskLevel,
  RiskPolicyMode,
  WikiFrontmatter,
} from "../shared/schemas.js";
import { scanTextForSecrets } from "./secrets-gate.js";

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

export function detectPotentialSecrets(text: string): string[] {
  const seen = new Set<string>();
  const matches: string[] = [];
  for (const finding of scanTextForSecrets("<proposal>", text)) {
    const message = `Possible secret detected (${finding.label})`;
    if (!seen.has(message)) {
      seen.add(message);
      matches.push(message);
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

  if (input.riskMode === "full_auto") {
    if (isInstructions) {
      reasons.push("Modifies Project Instructions (INSTRUCTIONS.md)");
    }
    return {
      risk: reasons.length > 0 ? "high" : "low",
      reasons,
    };
  }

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

    if (
      input.beforeRaw !== null &&
      input.action === "update" &&
      input.existingFrontmatter?.section !== "episodes"
    ) {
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
