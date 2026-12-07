import { ProxyChannel, type ChannelClient, type Event } from "@zcode/rpc";
import type { RemoteServiceAccess } from "@zcode/client";
import type {
  MobileRemoteProject,
  MobileRemoteProjectDirectory,
  MobileRemoteProjectTask,
} from "@/settings/mobileTargetController.js";

interface DirectoryEntry {
  id: string;
  hostId: string;
  projectId: string | null;
  name: string;
  legacyRoot?: string;
}

type HostProject = MobileRemoteProject & { rootPaths: string[]; deleted: boolean };

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

function readTree(value: unknown): { projects: HostProject[]; tasks: MobileRemoteProjectTask[] } {
  const tree = record(value);
  if (!Array.isArray(tree?.projects) || !Array.isArray(tree.tasks)) {
    throw new Error("Invalid remote project directory");
  }
  const projects: HostProject[] = [];
  const tasks: MobileRemoteProjectTask[] = [];
  for (const value of tree.projects) {
    const row = record(value);
    if (!row || typeof row.id !== "string" || typeof row.hostId !== "string" ||
      typeof row.name !== "string") continue;
    projects.push({
      id: row.id,
      hostId: row.hostId,
      name: row.name,
      offline: false,
      deleted: row.deleted === true,
      rootPaths: rootPaths(row.roots),
    });
  }
  for (const value of tree.tasks) {
    const row = record(value);
    if (!row || typeof row.taskId !== "string" || typeof row.hostId !== "string" ||
      (row.projectId !== null && typeof row.projectId !== "string") ||
      typeof row.workspacePath !== "string" || typeof row.title !== "string") continue;
    tasks.push({
      taskId: row.taskId,
      hostId: row.hostId,
      projectId: row.projectId,
      workspacePath: row.workspacePath,
      ...(typeof row.workspaceIdentity === "string" ? { workspaceIdentity: row.workspaceIdentity } : {}),
      title: row.title,
      createdAt: typeof row.createdAt === "number" ? row.createdAt : 0,
      updatedAt: typeof row.updatedAt === "number" ? row.updatedAt : 0,
      pinned: row.pinned === true,
      archived: row.archived === true,
    });
  }
  return { projects, tasks };
}

function rootPaths(value: unknown): string[] {
  return Array.isArray(value) ? value.flatMap((root) => {
    const path = record(root)?.rootPath;
    return typeof path === "string" ? [path] : [];
  }) : [];
}

function readEntries(value: unknown): DirectoryEntry[] | null {
  const directory = record(value);
  const entries = directory?.entries;
  const hosts = directory?.hosts;
  if (!Array.isArray(entries) || !Array.isArray(hosts)) return null;
  const hostIds = new Set(hosts.map((host) => record(host)?.id));
  return entries.flatMap((value) => {
    const row = record(value);
    if (!row || typeof row.id !== "string" || typeof row.hostId !== "string" ||
      !hostIds.has(row.hostId) || (row.projectId !== null && typeof row.projectId !== "string") ||
      typeof row.name !== "string" || row.deleted === true) return [];
    const roots = rootPaths(row.roots);
    const legacyPath = row.projectId === null ? record(row.legacyWorkspace)?.workspacePath :
      row.projectId.startsWith("legacy-single-root:") && roots.length === 1 ? roots[0] : undefined;
    return [{
      id: row.id, hostId: row.hostId, projectId: row.projectId, name: row.name,
      ...(typeof legacyPath === "string" ? { legacyRoot: legacyPath } : {}),
    }];
  });
}

function resolveProject(entry: DirectoryEntry, projects: HostProject[]): HostProject | undefined {
  const scoped = projects.filter((project) => project.hostId === entry.hostId);
  const exact = scoped.find((project) => project.id === entry.projectId);
  const legacyRoot = entry.legacyRoot;
  if (exact || !legacyRoot) return exact;
  const matching = scoped.filter((project) => !project.deleted && project.rootPaths.includes(legacyRoot));
  return matching.length === 1 ? matching[0] : undefined;
}

/** 窗口项目树是侧栏权威。workspace-list 只负责桥接，不能代替项目树。 */
export function watchRemoteProjectDirectory({
  client,
  services,
  useWindowDirectory,
  previousDirectory,
  onChange,
}: {
  client: ChannelClient;
  services: RemoteServiceAccess;
  useWindowDirectory: boolean;
  previousDirectory?: MobileRemoteProjectDirectory;
  onChange: (directory: MobileRemoteProjectDirectory) => void;
}): () => void {
  const project = ProxyChannel.toService<{ readTree(input?: { hostId: string }): Promise<unknown> }>(
    client.getChannel(useWindowDirectory ? "window-project" : "project"),
  );
  const members = ProxyChannel.toService<{ readDirectory(): Promise<unknown> }>(
    client.getChannel(useWindowDirectory ? "window-remote-projects" : "remote-projects"),
  );
  const windowChanges = useWindowDirectory
    ? ProxyChannel.toService<{ onDidChange: Event<void> }>(client.getChannel("window-project-changes"))
    : null;
  let disposed = false;
  let reading = false;
  let dirty = false;
  let previous = previousDirectory;

  async function refresh() {
    dirty = true;
    if (reading || disposed) return;
    reading = true;
    try {
      while (dirty && !disposed) {
        dirty = false;
        try {
          const local = readTree(await project.readTree());
          const entries = await members.readDirectory().then(readEntries, () => null);
          if (disposed || dirty) continue;
          const remote = await Promise.all(
            [...new Set((entries ?? []).map((entry) => entry.hostId))].map(async (hostId) => {
              try {
                return [hostId, readTree(await project.readTree({ hostId }))] as const;
              } catch {
                return [hostId, null] as const;
              }
            }),
          );
          if (disposed || dirty) continue;
          const byHost = new Map(remote);
          const retainedProjects = new Map<string, MobileRemoteProject>();
          if (entries === null) {
            // 成员目录暂时不可读时，缺席不能解释为移除了远端项目。
            for (const row of previous?.projects ?? []) {
              if (row.hostId !== "local") retainedProjects.set(JSON.stringify([row.hostId, row.id]), row);
            }
          }
          for (const entry of entries ?? []) {
            const project = resolveProject(entry, byHost.get(entry.hostId)?.projects ?? []);
            if (project?.deleted) continue;
            const row = project ?? {
              id: entry.projectId ?? `legacy:${entry.id}`,
              hostId: entry.hostId,
              name: entry.name,
              offline: true,
            };
            retainedProjects.set(JSON.stringify([row.hostId, row.id]), row);
          }
          const retainedTasks = entries === null
            ? previous?.tasks.filter((task) => task.hostId !== "local") ?? []
            : remote.flatMap(([hostId, tree]) =>
            (tree?.tasks ?? previous?.tasks ?? []).filter((task) => task.hostId === hostId &&
              (task.projectId === null || retainedProjects.has(JSON.stringify([task.hostId, task.projectId]))),
            ));
          previous = {
            projects: [...local.projects.filter((project) => !project.deleted), ...retainedProjects.values()],
            tasks: [...local.tasks, ...retainedTasks],
          };
          onChange(previous);
        } catch {
          // 老 Host 没有项目 RPC；临时故障也不抹掉这个设备已显示的项目快照。
        }
      }
    } finally {
      reading = false;
    }
  }

  const subscription = windowChanges
    ? windowChanges.onDidChange(() => void refresh())
    : services.broadcastService.onMessage((message) => {
        if (message.channel === "state:projects") void refresh();
      });
  void refresh();
  return () => {
    disposed = true;
    subscription.dispose();
  };
}
