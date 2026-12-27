import { useEffect, useState } from "react";

export type MobileTargetMode = "local" | "remote";

export type MobileRemoteConnectionStatus =
  | "disconnected"
  | "connecting"
  | "authenticating"
  | "waiting"
  | "reconnecting"
  | "paired"
  | "error";

export interface MobileRemoteWorkspaceItem {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  label: string;
  workspacePurpose?: "project" | "conversation";
  kind: "local" | "remote";
  connectionState?: "connected" | "disconnected" | "reconnecting";
  lastConnectionError?: string;
}

export interface MobileRemoteProject {
  id: string;
  hostId: string;
  name: string;
  offline: boolean;
  /** 旧版目录没有项目 ID，重建桥接后用同一条目和根路径找回已确认的映射。 */
  legacyEntryId?: string;
  legacyRoot?: string;
}

export interface MobileRemoteProjectTask {
  taskId: string;
  hostId: string;
  projectId: string | null;
  workspacePath: string;
  workspaceIdentity?: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  pinned: boolean;
  archived: boolean;
}

export interface MobileRemoteProjectDirectory {
  projects: MobileRemoteProject[];
  tasks: MobileRemoteProjectTask[];
}

export type MobileRemoteProjectTarget =
  | { projectId: string; hostId: string }
  | Pick<MobileRemoteProjectTask, "taskId" | "hostId" | "workspacePath" | "workspaceIdentity">;

export interface MobileRemoteDeviceSummary {
  key: string;
  name: string;
  mid: string | null;
  sidPresent: boolean;
  platform: string | null;
  appVersion: string | null;
  online: boolean | null;
  saved: boolean;
  lastConnectedAt: number | null;
  status: MobileRemoteConnectionStatus;
  errorMessage: string | null;
  workspacesCount: number;
}

export interface MobileTargetSnapshot {
  activeMode: MobileTargetMode;
  activeDeviceKey: string | null;
  activeDeviceName: string | null;
  activeStatus: MobileRemoteConnectionStatus;
  activeErrorMessage: string | null;
  needsLocalLogin: boolean;
  loadingDevices: boolean;
  devices: MobileRemoteDeviceSummary[];
  workspaces: MobileRemoteWorkspaceItem[];
  projectDirectory?: MobileRemoteProjectDirectory;
  activeWorkspaceKey: string | null;
  activeTaskId: string | null;
}

export interface MobileTargetController {
  getSnapshot(): MobileTargetSnapshot;
  subscribe(listener: () => void): () => void;
  selectLocal(): void;
  connectDevice(deviceKey: string): Promise<void>;
  disconnectDevice(deviceKey: string): void;
  removeSavedDevice(deviceKey: string): Promise<void>;
  connectByUrl(rawUrl: string): Promise<{ ok: boolean; error?: string; deviceKey?: string }>;
  scanAndConnect(): Promise<{
    ok: boolean;
    cancelled?: boolean;
    error?: string;
    deviceKey?: string;
  }>;
  refreshAccountDevices(): Promise<void>;
  openWebFallback(deviceKey?: string): Promise<{ ok: boolean; error?: string }>;
  switchRemoteWorkspace(workspaceKey: string, taskId?: string): Promise<void>;
  openRemoteProjectTarget(target: MobileRemoteProjectTarget): Promise<void>;
  retryActiveConnection(): Promise<void>;
}

const CONTROLLER_GLOBAL_KEY = "__zcodeMobileTargetController";
const CONTROLLER_CHANGE_EVENT = "zcode-mobile:target-controller-ready";

export function setMobileTargetController(controller: MobileTargetController | null): void {
  const host = globalThis as Record<string, unknown>;
  if (controller) {
    host[CONTROLLER_GLOBAL_KEY] = controller;
  } else {
    delete host[CONTROLLER_GLOBAL_KEY];
  }
  globalThis.dispatchEvent?.(new Event(CONTROLLER_CHANGE_EVENT));
}

export function getMobileTargetController(): MobileTargetController | null {
  const candidate = (globalThis as Record<string, unknown>)[CONTROLLER_GLOBAL_KEY];
  if (
    candidate &&
    typeof candidate === "object" &&
    typeof (candidate as MobileTargetController).getSnapshot === "function" &&
    typeof (candidate as MobileTargetController).subscribe === "function"
  ) {
    return candidate as MobileTargetController;
  }
  return null;
}

export function useMobileTargetController(): {
  controller: MobileTargetController;
  snapshot: MobileTargetSnapshot;
} | null {
  const [controller, setController] = useState<MobileTargetController | null>(() =>
    getMobileTargetController(),
  );
  const [, setVersion] = useState(0);

  useEffect(() => {
    const syncController = () => setController(getMobileTargetController());
    syncController();
    globalThis.addEventListener?.(CONTROLLER_CHANGE_EVENT, syncController);
    return () => {
      globalThis.removeEventListener?.(CONTROLLER_CHANGE_EVENT, syncController);
    };
  }, []);

  useEffect(() => {
    if (!controller) return;
    setVersion((v) => v + 1);
    return controller.subscribe(() => setVersion((v) => v + 1));
  }, [controller]);

  if (!controller) return null;
  return {
    controller,
    snapshot: controller.getSnapshot(),
  };
}
