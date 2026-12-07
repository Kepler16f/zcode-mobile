import { useMemo } from "react";
import { isWorkspaceTab, type WorkspaceTabState } from "@/store/tabStore.js";

function isLocalWorkspaceTab(tab: WorkspaceTabState): boolean {
  return !tab.remoteSessionId && !tab.remoteTarget && !tab.workspaceIdentity;
}

export function useLocalWorkspaceScopes({
  workspaceTabs,
  includeRemoteDesktopScopes = false,
}: {
  workspaceTabs: WorkspaceTabState[];
  includeRemoteDesktopScopes?: boolean;
}): WorkspaceTabState[] {
  return useMemo(
    () =>
      workspaceTabs.filter((tab) => {
        if (!isWorkspaceTab(tab)) {
          return false;
        }
        if (includeRemoteDesktopScopes) {
          // 移动远控桌面模式下，桌面端已打开的本地及 WSL/SSH 工作区统一由远控代理的
          // windowControllerService 聚合查询，不得因带 workspaceIdentity/remoteSessionId 被过滤。
          return true;
        }
        // pinned 查询只使用当前窗口已经打开的本地 workspace。
        // 远端 workspace 即使持久化在 lastWorkspaceSession 中，也不能兜底混入本地查询，
        // 否则没有 remoteSessionId 时会落到本地服务，导致同路径任务串读。
        return isLocalWorkspaceTab(tab);
      }),
    [includeRemoteDesktopScopes, workspaceTabs],
  );
}
