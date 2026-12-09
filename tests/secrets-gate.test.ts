import { describe, expect, it } from "vitest";
import { parseWikiPage, serializeWikiPage } from "../server/frontmatter.js";
import {
  maskSecretValue,
  reattachLocalSources,
  sanitizePlainTextForExport,
  sanitizeWikiPageForExport,
  scanTextForSecrets,
} from "../server/secrets-gate.js";
import type { WikiFrontmatter } from "../shared/schemas.js";

function makeSampleFrontmatter(overrides: Partial<WikiFrontmatter> = {}): WikiFrontmatter {
  return {
    title: "API Auth Architecture",
    section: "concepts",
    kind: "fact",
    status: "active",
    pinned: false,
    confidence: "high",
    summary: "Located in /Users/alice/work/my-app/src/auth.ts",
    tags: ["auth"],
    refs: ["/Users/alice/work/my-app/src/auth.ts"],
    valid_from: "2026-12-09T10:00:00.000Z",
    last_verified_at: "2026-12-09T10:00:00.000Z",
    superseded_by: null,
    sources: [
      {
        agentId: "agt_secret_session",
        workspaceId: "wks_local_only",
        turnId: "turn_99",
        fromSeq: 12,
        toSeq: 18,
        actor: "extractor",
        timestamp: "2026-12-09T10:00:00.000Z",
      },
      {
        actor: "user",
        timestamp: "2026-12-09T11:00:00.000Z",
      },
    ],
    ...overrides,
  };
}

describe("secrets-gate & export sanitizer", () => {
  it("detects major credential patterns and never exposes raw secrets in masked excerpts", () => {
    const openaiKey = ["sk", "proj", "AbCdEfGhIjKlMnOpQrStUvWx123456"].join("-");
    const anthropicKey = ["sk", "ant", "api03", "AbCdEfGhIjKlMnOpQrStUvWx123456"].join("-");
    const stripeKey = ["sk", "live", "51AbCdEfGhIjKlMnOpQrStUv"].join("_");
    const ghToken = ["ghp", "1234567890abcdefghij1234567890"].join("_");
    const ghPat = ["github", "pat", "11ABCDEFG", "0123456789abcdefghij"].join("_");
    const awsKey = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const slackToken = ["xoxb", "123456789012", "123456789012", "AbCdEfGhIj"].join("-");
    const googleKey = ["AIza", "SyDaGmWKa4JsXZ-HjGw7ISLn_3namBGtQe0"].join("");
    const hfToken = ["hf", "AbCdEfGhIjKlMnOpQrStUvWxYz1234"].join("_");
    const npmToken = ["npm", "AbCdEfGhIjKlMnOpQrStUvWxYz123456"].join("_");
    const pemHeader = ["-----BEGIN ", "RSA ", "PRIVATE KEY-----"].join("");
    const jwt = [
      "eyJhbGciOiJIUzI1NiJ9",
      "eyJzdWIiOiIxMjM0NTY3ODkwIn0",
      "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
    ].join(".");

    const samples: Array<{ ruleId: string; raw: string; line: string }> = [
      {
        ruleId: "private-key",
        raw: pemHeader,
        line: pemHeader,
      },
      {
        ruleId: "openai-key",
        raw: openaiKey,
        line: `OPENAI_KEY=${openaiKey}`,
      },
      {
        ruleId: "anthropic-key",
        raw: anthropicKey,
        line: `key: ${anthropicKey}`,
      },
      {
        ruleId: "stripe-key",
        raw: stripeKey,
        line: `stripe=${stripeKey}`,
      },
      {
        ruleId: "github-token",
        raw: ghToken,
        line: `Use ${ghToken} for CLI auth`,
      },
      {
        ruleId: "github-pat",
        raw: ghPat,
        line: `token = ${ghPat}`,
      },
      {
        ruleId: "aws-access-key",
        raw: awsKey,
        line: `aws id ${awsKey}`,
      },
      {
        ruleId: "slack-token",
        raw: slackToken,
        line: `bot=${slackToken}`,
      },
      {
        ruleId: "google-api-key",
        raw: googleKey,
        line: `mapsKey: ${googleKey}`,
      },
      {
        ruleId: "huggingface-token",
        raw: hfToken,
        line: `HF: ${hfToken}`,
      },
      {
        ruleId: "npm-token",
        raw: npmToken,
        line: `NPM: ${npmToken}`,
      },
      {
        ruleId: "jwt-token",
        raw: jwt,
        line: `Authorization: Bearer ${jwt}`,
      },
      {
        ruleId: "credential-url",
        raw: "Sup3rS3cretPw",
        line: "DB=postgres://admin:Sup3rS3cretPw@db.prod.local:5432/paseo",
      },
      {
        ruleId: "secret-assignment",
        raw: "MyVerySecretValue998877",
        line: 'client_secret = "MyVerySecretValue998877"',
      },
      {
        ruleId: "high-entropy-secret",
        raw: "k9#mP2$vL8!qR5@nZ4^xW7&yT1",
        line: 'service credential: "k9#mP2$vL8!qR5@nZ4^xW7&yT1"',
      },
    ];

    for (const sample of samples) {
      const findings = scanTextForSecrets("concepts/test.md", sample.line);
      expect(
        findings.some((f) => f.ruleId === sample.ruleId),
        `expected ${sample.ruleId} to trigger`,
      ).toBe(true);
      for (const finding of findings) {
        expect(finding.excerpt).not.toContain(sample.raw);
        expect(finding.excerpt).toContain("****");
        expect(finding.line).toBe(1);
      }
    }

    expect(maskSecretValue("short")).toBe("****");
  });

  it("ignores template placeholders, hashes, paths, inline markers, and allowlisted fingerprints", () => {
    const ignoredGhToken = ["ghp", "1234567890abcdefghij1234567890"].join("_");
    const dummyOpenAiKey = ["sk", "proj", "AbCdEfGhIjKlMnOpQrStUvWx123456"].join("-");

    const cleanDoc = [
      "Database URL template: postgres://user:pass@localhost:5432/dev",
      'Example config: api_key = "your_placeholder_api_key_here"',
      "Commit SHA: a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2",
      "UUID token reference: 123e4567-e89b-12d3-a456-426614174000",
      "Source file token path: server/very-long-module-token-path/index.ts",
      `Ignored line: ${ignoredGhToken} <!-- secrets-ok -->`,
    ].join("\n");

    expect(scanTextForSecrets("concepts/clean.md", cleanDoc)).toEqual([]);

    const falsePositiveDoc = `Example dummy key: ${dummyOpenAiKey}`;
    const firstPass = scanTextForSecrets("concepts/doc.md", falsePositiveDoc);
    expect(firstPass).toHaveLength(1);
    const secondPass = scanTextForSecrets("concepts/doc.md", falsePositiveDoc, [
      firstPass[0]!.fingerprint,
    ]);
    expect(secondPass).toEqual([]);
  });

  it("scrubs local paths and turn provenance on export while preserving reattachment locally", () => {
    const plain = sanitizePlainTextForExport(
      "Edit /Users/alice/work/my-app/server/index.ts or /Users/alice/.config/paseo/cfg.json in (/Users/alice/work/my-app)",
      {
        projectRootPath: "/Users/alice/work/my-app",
        homeDir: "/Users/alice",
      },
    );
    expect(plain).toBe("Edit server/index.ts or ~/.config/paseo/cfg.json in (.)");

    const raw = serializeWikiPage(
      makeSampleFrontmatter(),
      "Check /Users/alice/work/my-app/src/auth.ts and /Users/alice/.ssh/config.",
    );

    const { exportedRaw, localRichSources } = sanitizeWikiPageForExport(raw, {
      section: "concepts",
      slug: "api-auth",
      projectRootPath: "/Users/alice/work/my-app",
      homeDir: "/Users/alice",
    });

    expect(exportedRaw).not.toContain("/Users/alice/work/my-app");
    expect(exportedRaw).not.toContain("/Users/alice/.ssh");
    expect(exportedRaw).not.toContain("agt_secret_session");
    expect(exportedRaw).not.toContain("wks_local_only");
    expect(exportedRaw).not.toContain("fromSeq");
    expect(exportedRaw).toContain("src/auth.ts");
    expect(exportedRaw).toContain("~/.ssh/config");

    expect(localRichSources).toHaveLength(1);
    expect(localRichSources[0]?.agentId).toBe("agt_secret_session");
    expect(localRichSources[0]?.fromSeq).toBe(12);

    const parsedExported = parseWikiPage(exportedRaw, { section: "concepts", slug: "api-auth" });
    const reattached = reattachLocalSources(parsedExported.frontmatter.sources, localRichSources);
    expect(reattached[0]).toMatchObject({
      agentId: "agt_secret_session",
      workspaceId: "wks_local_only",
      turnId: "turn_99",
      fromSeq: 12,
      toSeq: 18,
      actor: "extractor",
    });
    expect(reattached[1]).toEqual({
      actor: "user",
      timestamp: "2026-12-09T11:00:00.000Z",
    });
  });
});
