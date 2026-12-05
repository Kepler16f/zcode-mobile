import type { WorkspacePurpose } from "@zcode/shared";
import type { WorkspaceTabState } from "@/store/tabStore.js";

const DEFAULT_CONVERSATION_WORKSPACE_RE = /(?:^|[\\/])\.zcode[\\/]workspace[\\/]default[\\/]?$/i;

/**
 * 识别应用自有的非项目对话默认工作目录（`<dataRoot>/.zcode/workspace/default`）。
 * 无论是本地历史配置缺失 `workspacePurpose`，还是桌面 4.0.0 远控未下发 `workspacePurpose`，
 * 该目录始终属于「任务/对话」分区，绝不应被展示为名为 `default` 的项目。
 */
export function isDefaultConversationWorkspacePath(
  workspacePath: string | null | undefined,
): boolean {
  if (!workspacePath) {
    return false;
  }
  return DEFAULT_CONVERSATION_WORKSPACE_RE.test(workspacePath.trim());
}

export function resolveWorkspacePurpose(target: {
  workspacePath?: string | null;
  workspacePurpose?: WorkspacePurpose;
}): WorkspacePurpose {
  if (
    target.workspacePurpose === "conversation" ||
    isDefaultConversationWorkspacePath(target.workspacePath)
  ) {
    return "conversation";
  }
  return "project";
}

export function partitionWorkspaceTabsByPurpose(workspaceTabs: WorkspaceTabState[]): {
  allTaskWorkspaceTabs: WorkspaceTabState[];
  conversationWorkspaceTabs: WorkspaceTabState[];
  projectWorkspaceTabs: WorkspaceTabState[];
} {
  const conversationWorkspaceTabs: WorkspaceTabState[] = [];
  const projectWorkspaceTabs: WorkspaceTabState[] = [];
  for (const tab of workspaceTabs) {
    if (resolveWorkspacePurpose(tab) === "conversation") {
      conversationWorkspaceTabs.push(tab);
    } else {
      projectWorkspaceTabs.push(tab);
    }
  }
  return {
    allTaskWorkspaceTabs: workspaceTabs,
    conversationWorkspaceTabs,
    projectWorkspaceTabs,
  };
}
