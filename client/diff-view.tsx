import type { PluginTheme } from "@getpaseo/plugin";
import { useMemo } from "react";
import { Text, View } from "react-native";
import type { DiffLine } from "../shared/schemas.js";

export interface DiffViewProps {
  lines: readonly DiffLine[];
  theme: PluginTheme;
  maxLines?: number;
}

export function DiffView({ lines, theme, maxLines = 160 }: DiffViewProps) {
  const visibleLines = useMemo(
    () => (lines.length > maxLines ? lines.slice(0, maxLines) : lines),
    [lines, maxLines],
  );
  const truncatedCount = Math.max(0, lines.length - visibleLines.length);

  const styles = useMemo(
    () => ({
      container: {
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 8,
        backgroundColor: theme.colors.surface0,
        overflow: "hidden" as const,
      },
      row: {
        paddingHorizontal: 10,
        paddingVertical: 2,
        flexDirection: "row" as const,
        gap: 6,
      },
      addRow: {
        backgroundColor: `${theme.colors.statusSuccess}18`,
      },
      removeRow: {
        backgroundColor: `${theme.colors.statusDanger}18`,
      },
      prefix: {
        fontFamily: "monospace",
        fontSize: 12,
        width: 12,
      },
      lineText: {
        fontFamily: "monospace",
        fontSize: 12,
        flex: 1,
      },
      emptyText: {
        padding: 10,
        fontSize: 12,
        color: theme.colors.foregroundMuted,
      },
      truncatedText: {
        paddingHorizontal: 10,
        paddingVertical: 6,
        fontSize: 11,
        color: theme.colors.foregroundMuted,
        borderTopWidth: 1,
        borderTopColor: theme.colors.border,
      },
    }),
    [theme],
  );

  if (lines.length === 0) {
    return (
      <View style={styles.container}>
        <Text style={styles.emptyText}>No textual diff.</Text>
      </View>
    );
  }

  return (
    <View style={styles.container}>
      {visibleLines.map((entry, idx) => {
        const isAdd = entry.type === "add";
        const isRemove = entry.type === "remove";
        const prefix = isAdd ? "+" : isRemove ? "-" : " ";
        const color = isAdd
          ? theme.colors.statusSuccess
          : isRemove
            ? theme.colors.statusDanger
            : theme.colors.foregroundMuted;

        return (
          <View
            key={`${idx}-${entry.type}`}
            style={[
              styles.row,
              isAdd ? styles.addRow : isRemove ? styles.removeRow : undefined,
            ]}
          >
            <Text style={[styles.prefix, { color }]}>{prefix}</Text>
            <Text
              style={[
                styles.lineText,
                { color: isAdd || isRemove ? theme.colors.foreground : theme.colors.foregroundMuted },
              ]}
            >
              {entry.line || " "}
            </Text>
          </View>
        );
      })}
      {truncatedCount > 0 ? (
        <Text style={styles.truncatedText}>
          … {truncatedCount} more line{truncatedCount === 1 ? "" : "s"} omitted
        </Text>
      ) : null}
    </View>
  );
}
