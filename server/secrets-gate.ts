import { createHash } from "node:crypto";
import os from "node:os";
import type { SourceRef, TeamSyncFinding } from "../shared/schemas.js";
import { parseWikiPage, serializeWikiPage } from "./frontmatter.js";

const SECRETS_OK_MARKER = "<!-- secrets-ok -->";

const DUMMY_VALUE_PATTERNS: readonly RegExp[] = [
  /example/i,
  /changeme/i,
  /placeholder/i,
  /your_/i,
  /dummy/i,
  /test_only/i,
  /xxxx/i,
  /\*\*\*\*/,
  /^</,
  /\$\{/,
  /process\.env/i,
  /^(?:pass|password|passwd|secret|token|user|username)$/i,
  /^(.)\1+$/,
];

function isDummyPlaceholder(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  return DUMMY_VALUE_PATTERNS.some((re) => re.test(trimmed));
}

export function maskSecretValue(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length <= 10) {
    return "****";
  }
  const masked = `${trimmed.slice(0, 4)}****${trimmed.slice(-4)}`;
  return masked.slice(0, 24);
}

export function computeFindingFingerprint(
  filePath: string,
  ruleId: string,
  rawMatch: string,
): string {
  return createHash("sha256")
    .update(`${filePath}\0${ruleId}\0${rawMatch}`)
    .digest("hex")
    .slice(0, 24);
}

export function shannonEntropy(str: string): number {
  if (!str) return 0;
  const counts = new Map<string, number>();
  for (const ch of str) {
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  const len = str.length;
  for (const count of counts.values()) {
    const p = count / len;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function buildMaskedExcerpt(line: string, secretValue: string): string {
  const masked = maskSecretValue(secretValue);
  const replaced = secretValue ? line.split(secretValue).join(masked) : masked;
  const compact = replaced.trim().replace(/\s+/g, " ");
  if (compact.length <= 120) return compact;
  const maskedPos = compact.indexOf(masked);
  if (maskedPos === -1) return compact.slice(0, 120);
  const start = Math.max(0, maskedPos - 40);
  const slice = compact.slice(start, start + 120);
  return start > 0 ? `...${slice.slice(3)}` : slice;
}

function hasMixedCharClasses(value: string): boolean {
  let classes = 0;
  if (/[a-z]/.test(value)) classes += 1;
  if (/[A-Z]/.test(value)) classes += 1;
  if (/[0-9]/.test(value)) classes += 1;
  if (/[^A-Za-z0-9]/.test(value)) classes += 1;
  return classes >= 3 || (/[a-zA-Z]/.test(value) && /[0-9]/.test(value));
}

interface SecretRuleSpec {
  ruleId: string;
  label: string;
  source: string;
  flags: string;
  extractValue?: (match: RegExpExecArray) => string;
  accept?: (value: string, fullMatch: string) => boolean;
}

const STRUCTURED_SECRET_RULES: readonly SecretRuleSpec[] = [
  {
    ruleId: "private-key",
    label: "Private key block",
    source: "-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----",
    flags: "g",
  },
  {
    ruleId: "anthropic-key",
    label: "Anthropic API key (sk-ant-)",
    source: "\\bsk-ant-[A-Za-z0-9_-]{20,}\\b",
    flags: "g",
  },
  {
    ruleId: "stripe-key",
    label: "Stripe secret key",
    source: "\\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\\b",
    flags: "g",
  },
  {
    ruleId: "openai-key",
    label: "OpenAI / API key prefix (sk-)",
    source: "\\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}\\b",
    flags: "g",
    accept: (value) => !value.startsWith("sk-ant-"),
  },
  {
    ruleId: "github-token",
    label: "GitHub token",
    source: "\\bgh[pousr]_[A-Za-z0-9]{20,}\\b",
    flags: "g",
  },
  {
    ruleId: "github-pat",
    label: "GitHub fine-grained PAT",
    source: "\\bgithub_pat_[A-Za-z0-9_]{20,}\\b",
    flags: "g",
  },
  {
    ruleId: "aws-access-key",
    label: "AWS Access Key ID",
    source: "\\b(?:AKIA|ASIA)[0-9A-Z]{16}\\b",
    flags: "g",
  },
  {
    ruleId: "slack-token",
    label: "Slack token",
    source: "\\bxox[baprs]-[A-Za-z0-9-]{12,}\\b",
    flags: "g",
  },
  {
    ruleId: "google-api-key",
    label: "Google API key (AIza)",
    source: "\\bAIza[0-9A-Za-z_-]{35}\\b",
    flags: "g",
  },
  {
    ruleId: "huggingface-token",
    label: "Hugging Face token (hf_)",
    source: "\\bhf_[A-Za-z0-9]{20,}\\b",
    flags: "g",
  },
  {
    ruleId: "npm-token",
    label: "npm access token (npm_)",
    source: "\\bnpm_[A-Za-z0-9]{20,}\\b",
    flags: "g",
  },
  {
    ruleId: "jwt-token",
    label: "JWT bearer token",
    source: "\\beyJ[A-Za-z0-9_-]{10,}\\.eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\b",
    flags: "g",
  },
  {
    ruleId: "bearer-token",
    label: "Bearer token",
    source: "\\bBearer\\s+([A-Za-z0-9._~+/-]{24,}=*)\\b",
    flags: "g",
    extractValue: (m) => m[1] ?? m[0],
    accept: (value) => !isDummyPlaceholder(value),
  },
  {
    ruleId: "credential-url",
    label: "URL with embedded password",
    source:
      "\\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\\+srv)?|redis|rediss|amqp|amqps|https?):\\/\\/[^/\\s:@]+:([^/\\s@]{6,})@[^\\s\"'<>`]+",
    flags: "gi",
    extractValue: (m) => m[1] ?? m[0],
    accept: (value) => !isDummyPlaceholder(value),
  },
  {
    ruleId: "secret-assignment",
    label: "Inline secret assignment",
    source:
      "\\b(?:api_?key|apiKey|secret(?:_?key)?|access_?token|auth_?token|refresh_?token|client_?secret|password|passwd|private_?key|webhook_?secret|token)\\s*[:=]\\s*[\"']?([A-Za-z0-9/+_.-]{16,})[\"']?",
    flags: "gi",
    extractValue: (m) => m[1] ?? m[0],
    accept: (value) => !isDummyPlaceholder(value),
  },
];

const ENTROPY_CONTEXT_RE =
  /(?:secret|token|apikey|api_key|password|passwd|credential|bearer|private_key)/i;
const ENTROPY_CANDIDATE_RE =
  /(?:["']([^\s"']{24,})["']|[:=]\s*([^\s"'`,;]{24,}))/g;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_DIGEST_RE = /^[0-9a-f]{32,64}$/i;
const URL_RE = /^[a-z]+:\/\//i;

export function scanTextForSecrets(
  filePath: string,
  content: string,
  allowlistedFingerprints: readonly string[] = [],
): TeamSyncFinding[] {
  try {
    const allowlist = new Set(allowlistedFingerprints);
    const findings: TeamSyncFinding[] = [];
    const seen = new Set<string>();
    const lines = content.replace(/\r\n?/g, "\n").split("\n");

    for (let idx = 0; idx < lines.length; idx += 1) {
      const lineText = lines[idx] ?? "";
      if (!lineText || lineText.includes(SECRETS_OK_MARKER)) {
        continue;
      }
      const lineNumber = idx + 1;
      const matchedValuesOnLine = new Set<string>();

      for (const rule of STRUCTURED_SECRET_RULES) {
        const re = new RegExp(rule.source, rule.flags);
        let match: RegExpExecArray | null;
        while ((match = re.exec(lineText)) !== null) {
          const fullMatch = match[0];
          const secretValue = rule.extractValue ? rule.extractValue(match) : fullMatch;
          if (!secretValue) continue;
          if (rule.accept && !rule.accept(secretValue, fullMatch)) continue;

          matchedValuesOnLine.add(secretValue);
          const fingerprint = computeFindingFingerprint(filePath, rule.ruleId, secretValue);
          if (allowlist.has(fingerprint)) continue;

          const dedupeKey = `${lineNumber}\0${fingerprint}`;
          if (seen.has(dedupeKey)) continue;
          seen.add(dedupeKey);

          findings.push({
            filePath,
            ruleId: rule.ruleId,
            label: rule.label,
            line: lineNumber,
            excerpt: buildMaskedExcerpt(lineText, secretValue),
            fingerprint,
          });
        }
      }

      if (ENTROPY_CONTEXT_RE.test(lineText)) {
        const candRe = new RegExp(ENTROPY_CANDIDATE_RE.source, "g");
        let candMatch: RegExpExecArray | null;
        while ((candMatch = candRe.exec(lineText)) !== null) {
          const candidate = (candMatch[1] ?? candMatch[2] ?? "").trim();
          if (candidate.length < 24) continue;
          if (matchedValuesOnLine.has(candidate)) continue;
          if (isDummyPlaceholder(candidate)) continue;
          if (UUID_RE.test(candidate) || HEX_DIGEST_RE.test(candidate) || URL_RE.test(candidate)) {
            continue;
          }
          if (candidate.includes("/")) continue;
          if (!hasMixedCharClasses(candidate)) continue;
          if (shannonEntropy(candidate) < 4.2) continue;

          const fingerprint = computeFindingFingerprint(
            filePath,
            "high-entropy-secret",
            candidate,
          );
          if (allowlist.has(fingerprint)) continue;

          const dedupeKey = `${lineNumber}\0${fingerprint}`;
          if (seen.has(dedupeKey)) continue;
          seen.add(dedupeKey);

          findings.push({
            filePath,
            ruleId: "high-entropy-secret",
            label: "High-entropy secret candidate",
            line: lineNumber,
            excerpt: buildMaskedExcerpt(lineText, candidate),
            fingerprint,
          });
        }
      }
    }

    return findings;
  } catch (err) {
    return [
      {
        filePath,
        ruleId: "scanner-error",
        label: "Secrets scanner error (fail-closed)",
        line: 1,
        excerpt: err instanceof Error ? err.message.slice(0, 120) : "Unexpected scanner failure",
        fingerprint: "scanner-error",
      },
    ];
  }
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function sanitizePlainTextForExport(
  text: string,
  opts: { projectRootPath?: string; homeDir?: string } = {},
): string {
  let out = text.replace(/\r\n?/g, "\n");

  const root = opts.projectRootPath?.trim().replace(/\/+$/, "") ?? "";
  if (root.length > 1) {
    out = out.split(`${root}/`).join("");
    const bareRootRe = new RegExp(`${escapeRegExp(root)}(?=$|[\\s"'\\x60),.;:\\]])`, "g");
    out = out.replace(bareRootRe, ".");
  }

  const home = (opts.homeDir ?? os.homedir()).trim().replace(/\/+$/, "");
  if (home.length > 1) {
    out = out.split(`${home}/`).join("~/");
  }

  return out;
}

export function scrubSourcesForExport(sources: readonly SourceRef[]): {
  scrubbed: SourceRef[];
  localRich: SourceRef[];
} {
  const localRich: SourceRef[] = [];
  const scrubbed: SourceRef[] = [];

  for (const s of sources) {
    if (
      s.agentId !== undefined ||
      s.workspaceId !== undefined ||
      s.turnId !== undefined ||
      s.fromSeq !== undefined ||
      s.toSeq !== undefined
    ) {
      localRich.push(s);
    }
    const prev = scrubbed[scrubbed.length - 1];
    if (!prev || prev.actor !== s.actor || prev.timestamp !== s.timestamp) {
      scrubbed.push({ actor: s.actor, timestamp: s.timestamp });
    }
  }

  return { scrubbed, localRich };
}

export function reattachLocalSources(
  remoteSources: readonly SourceRef[],
  localRich: readonly SourceRef[],
): SourceRef[] {
  if (localRich.length === 0) {
    return [...remoteSources];
  }
  const byKey = new Map<string, SourceRef[]>();
  for (const local of localRich) {
    const k = `${local.actor}\0${local.timestamp}`;
    const arr = byKey.get(k) ?? [];
    arr.push(local);
    byKey.set(k, arr);
  }

  return remoteSources.map((src) => {
    const k = `${src.actor}\0${src.timestamp}`;
    const matches = byKey.get(k);
    if (!matches || matches.length === 0) return src;
    const picked = matches.shift()!;
    return {
      ...src,
      ...(picked.agentId !== undefined ? { agentId: picked.agentId } : {}),
      ...(picked.workspaceId !== undefined ? { workspaceId: picked.workspaceId } : {}),
      ...(picked.turnId !== undefined ? { turnId: picked.turnId } : {}),
      ...(picked.fromSeq !== undefined ? { fromSeq: picked.fromSeq } : {}),
      ...(picked.toSeq !== undefined ? { toSeq: picked.toSeq } : {}),
    };
  });
}

export function sanitizeWikiPageForExport(
  raw: string,
  opts: {
    section: string;
    slug: string;
    projectRootPath?: string;
    homeDir?: string;
  },
): { exportedRaw: string; localRichSources: SourceRef[] } {
  const parsed = parseWikiPage(raw, { section: opts.section, slug: opts.slug });
  const { scrubbed, localRich } = scrubSourcesForExport(parsed.frontmatter.sources);

  const sanitizedSummary = sanitizePlainTextForExport(parsed.frontmatter.summary, {
    projectRootPath: opts.projectRootPath,
    homeDir: opts.homeDir,
  });
  const sanitizedRefs = parsed.frontmatter.refs.map((ref) =>
    sanitizePlainTextForExport(ref, {
      projectRootPath: opts.projectRootPath,
      homeDir: opts.homeDir,
    }),
  );
  const sanitizedBody = sanitizePlainTextForExport(parsed.body, {
    projectRootPath: opts.projectRootPath,
    homeDir: opts.homeDir,
  });

  const exportedRaw = serializeWikiPage(
    {
      ...parsed.frontmatter,
      section: opts.section,
      summary: sanitizedSummary,
      refs: sanitizedRefs,
      sources: scrubbed,
    },
    sanitizedBody,
  );

  return {
    exportedRaw,
    localRichSources: localRich,
  };
}
