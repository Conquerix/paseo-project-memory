import type { PluginTheme } from "@getpaseo/plugin";
import { Markdown } from "@getpaseo/plugin/client/ui";
import { type ReactNode, useMemo } from "react";
import { Linking, Text, View } from "react-native";
import type { WikiPageSummary } from "../shared/schemas.js";
import {
  humanizeWikiKey,
  parseMarkdownBlocksForWikiLinks,
  type WikiInlineToken,
} from "../shared/wiki-links.js";

export interface WikiMarkdownProps {
  content: string;
  pagesByKey: ReadonlyMap<string, WikiPageSummary>;
  theme: PluginTheme;
  onOpenPage: (key: string) => void;
}

export function resolveWikiDisplayTitle(
  key: string,
  pagesByKey: ReadonlyMap<string, WikiPageSummary>,
): string {
  return pagesByKey.get(key)?.frontmatter.title || humanizeWikiKey(key);
}

function renderInlineTokens(
  tokens: readonly WikiInlineToken[],
  pagesByKey: ReadonlyMap<string, WikiPageSummary>,
  theme: PluginTheme,
  onOpenPage: (key: string) => void,
): ReactNode[] {
  return tokens.map((token, idx) => {
    switch (token.type) {
      case "text":
        return token.text;
      case "code":
        return (
          <Text
            key={idx}
            style={{
              fontFamily: "monospace",
              fontSize: 12.5,
              backgroundColor: theme.colors.surface2,
              color: theme.colors.foreground,
            }}
          >
            {token.text}
          </Text>
        );
      case "bold":
        return (
          <Text key={idx} style={{ fontWeight: "700" }}>
            {token.children
              ? renderInlineTokens(token.children, pagesByKey, theme, onOpenPage)
              : token.text}
          </Text>
        );
      case "italic":
        return (
          <Text key={idx} style={{ fontStyle: "italic" }}>
            {token.children
              ? renderInlineTokens(token.children, pagesByKey, theme, onOpenPage)
              : token.text}
          </Text>
        );
      case "bold_italic":
        return (
          <Text key={idx} style={{ fontWeight: "700", fontStyle: "italic" }}>
            {token.children
              ? renderInlineTokens(token.children, pagesByKey, theme, onOpenPage)
              : token.text}
          </Text>
        );
      case "strike":
        return (
          <Text key={idx} style={{ textDecorationLine: "line-through" }}>
            {token.children
              ? renderInlineTokens(token.children, pagesByKey, theme, onOpenPage)
              : token.text}
          </Text>
        );
      case "link":
        return (
          <Text
            key={idx}
            accessibilityRole="link"
            onPress={() => void Linking.openURL(token.url).catch(() => {})}
            style={{
              color: theme.colors.accent,
              textDecorationLine: "underline",
            }}
          >
            {token.label}
          </Text>
        );
      case "wikilink": {
        const resolved = pagesByKey.has(token.key);
        const label = token.label || resolveWikiDisplayTitle(token.key, pagesByKey);
        return (
          <Text
            key={idx}
            accessibilityRole="link"
            onPress={() => onOpenPage(token.key)}
            style={{
              color: theme.colors.accent,
              fontWeight: "600",
              textDecorationLine: "underline",
              opacity: resolved ? 1 : 0.72,
            }}
          >
            {label}
          </Text>
        );
      }
    }
  });
}

function headingFontSize(level: number | undefined): number {
  switch (level) {
    case 1:
      return 20;
    case 2:
      return 17;
    case 3:
      return 15;
    default:
      return 14;
  }
}

export function WikiMarkdown({
  content,
  pagesByKey,
  theme,
  onOpenPage,
}: WikiMarkdownProps) {
  const blocks = useMemo(() => parseMarkdownBlocksForWikiLinks(content), [content]);

  if (blocks.length === 0) {
    return null;
  }

  return (
    <View style={{ gap: 8 }}>
      {blocks.map((block, idx) => {
        if (block.kind === "markdown") {
          return <Markdown key={idx}>{block.text}</Markdown>;
        }

        const inlineChildren = renderInlineTokens(block.tokens, pagesByKey, theme, onOpenPage);

        if (block.blockType === "heading") {
          return (
            <Text
              key={idx}
              style={{
                color: theme.colors.foreground,
                fontSize: headingFontSize(block.level),
                fontWeight: "700",
                marginTop: 4,
              }}
            >
              {inlineChildren}
            </Text>
          );
        }

        if (block.blockType === "blockquote") {
          return (
            <View
              key={idx}
              style={{
                borderLeftWidth: 3,
                borderLeftColor: theme.colors.accent,
                paddingLeft: 10,
                paddingVertical: 2,
              }}
            >
              <Text
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: 14,
                  lineHeight: 21,
                }}
              >
                {inlineChildren}
              </Text>
            </View>
          );
        }

        if (block.blockType === "list_item") {
          const marker =
            block.bullet && block.bullet.endsWith(".") ? block.bullet : "•";
          return (
            <View
              key={idx}
              style={{
                flexDirection: "row",
                alignItems: "flex-start",
                paddingLeft: block.indent * 16,
                gap: 6,
              }}
            >
              <Text
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: 14,
                  lineHeight: 21,
                }}
              >
                {marker}
              </Text>
              <Text
                style={{
                  flex: 1,
                  color: theme.colors.foreground,
                  fontSize: 14,
                  lineHeight: 21,
                }}
              >
                {inlineChildren}
              </Text>
            </View>
          );
        }

        return (
          <Text
            key={idx}
            style={{
              color: theme.colors.foreground,
              fontSize: 14,
              lineHeight: 21,
            }}
          >
            {inlineChildren}
          </Text>
        );
      })}
    </View>
  );
}
