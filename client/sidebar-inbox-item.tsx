import { type PluginSidebarItemProps, useRpc } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { Text, View } from "react-native";
import { inboxCountsRpc } from "../shared/rpc.js";
import { memoryQueryKeys, useMemoryLiveSync } from "./state.js";

export function SidebarInboxItem({
  theme,
  currentScreen,
  openScreen,
}: PluginSidebarItemProps) {
  const fetchCounts = useRpc(inboxCountsRpc);
  useMemoryLiveSync();

  const countsQuery = useQuery({
    queryKey: memoryQueryKeys.inboxCounts(),
    queryFn: () => fetchCounts({}),
    refetchInterval: 30_000,
  });

  const pending = countsQuery.data?.totalPending ?? 0;

  return (
    <SidebarRow
      icon="Brain"
      label="Memory Inbox"
      active={currentScreen?.screenId === "inbox"}
      onPress={() => openScreen({ screenId: "inbox" })}
      trailing={
        pending > 0 ? (
          <View
            style={{
              minWidth: 20,
              paddingHorizontal: 6,
              paddingVertical: 1,
              borderRadius: 10,
              backgroundColor: theme.colors.statusWarning,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text
              style={{
                color: theme.colors.surface0,
                fontSize: 11,
                fontWeight: "700",
              }}
            >
              {pending}
            </Text>
          </View>
        ) : undefined
      }
    />
  );
}
