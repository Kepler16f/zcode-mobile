import { CancellationTokenSource, ProxyChannel, type ChannelClient, type Event } from "@zcode/rpc";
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
  const project = client.getChannel(useWindowDirectory ? "window-project" : "project");
  const members = client.getChannel(useWindowDirectory ? "window-remote-projects" : "remote-projects");
  const windowChanges = useWindowDirectory
    ? ProxyChannel.toService<{ onDidChange: Event<void> }>(client.getChannel("window-project-changes"))
    : null;
  let generation = 0;
  let previous = previousDirectory;
  const pending = new Set<CancellationTokenSource>();

  // 直接使用通道的取消令牌，让挂起请求在超时、刷新或切换设备时释放 RPC 监听器。
  async function read(channel: typeof project, method: string, args: unknown[]) {
    const source = new CancellationTokenSource();
    pending.add(source);
    const timer = setTimeout(() => source.cancel(), 5000);
    try {
      return await channel.call(method, args, source.token);
    } finally {
      clearTimeout(timer);
      pending.delete(source);
      source.dispose();
    }
  }

  function invalidate() {
    generation++;
    for (const source of pending) source.cancel();
  }

  function refresh() {
    invalidate();
    const current = generation;
    const cached = previous;
    let local: ReturnType<typeof readTree> | undefined;
    let entries: DirectoryEntry[] | null = null;
    const trees = new Map<string, ReturnType<typeof readTree> | null>();

    // 每个主机独立发布。成员目录迟到时保留上轮快照，只有明确移除才删除。
    function publish() {
      if (generation !== current) return;
      const projects: MobileRemoteProject[] = local
        ? local.projects.filter(row => !row.deleted)
        : cached?.projects.filter(row => row.hostId === "local") ?? [];
      const tasks = local ? [...local.tasks] : cached?.tasks.filter(row => row.hostId === "local") ?? [];
      if (entries === null) {
        if (!local) return;
        projects.push(...(cached?.projects.filter(row => row.hostId !== "local") ?? []));
        tasks.push(...(cached?.tasks.filter(row => row.hostId !== "local") ?? []));
      } else {
        if (!local && !cached && !entries.length) return;
        const retained = new Map<string, MobileRemoteProject>();
        for (const entry of entries) {
          const tree = trees.get(entry.hostId);
          const resolved = tree && resolveProject(entry, tree.projects);
          if (resolved?.deleted) continue;
          const prior = tree ? undefined : cached?.projects.find(row => row.hostId === entry.hostId &&
            (entry.legacyRoot
              ? row.legacyEntryId === entry.id && row.legacyRoot === entry.legacyRoot
              : row.id === entry.projectId));
          const row = {
            id: resolved?.id ?? prior?.id ?? entry.projectId ?? "legacy:" + entry.id,
            hostId: entry.hostId,
            name: resolved?.name ?? prior?.name ?? entry.name,
            offline: resolved ? false : tree === undefined ? prior?.offline ?? true : true,
            ...(entry.legacyRoot ? { legacyEntryId: entry.id, legacyRoot: entry.legacyRoot } : {}),
          };
          retained.set(JSON.stringify([row.hostId, row.id]), row);
        }
        projects.push(...retained.values());
        for (const hostId of new Set(entries.map(entry => entry.hostId))) {
          const rows = trees.get(hostId)?.tasks ?? cached?.tasks ?? [];
          for (const task of rows) {
            if (task.hostId === hostId &&
              (task.projectId === null || retained.has(JSON.stringify([hostId, task.projectId])))) tasks.push(task);
          }
        }
      }
      previous = { projects, tasks };
      onChange(previous);
    }

    void read(project, "readTree", []).then(readTree).then(tree => {
      local = tree;
      publish();
    }, () => { /* 旧桌面没有项目通道，保留已有目录或兼容视图。 */ });
    void read(members, "readDirectory", []).then(readEntries).then(rows => {
      if (generation !== current || !rows) return;
      entries = rows;
      publish();
      for (const hostId of new Set(rows.map(entry => entry.hostId))) {
        void read(project, "readTree", [{ hostId }]).then(readTree).catch(() => null).then(tree => {
          trees.set(hostId, tree);
          publish();
        });
      }
    }, () => { /* 读取失败不视为清空成员。 */ });
  }

  let scheduled: ReturnType<typeof setTimeout> | undefined;
  function schedule() {
    if (scheduled !== undefined) return;
    scheduled = setTimeout(() => {
      scheduled = undefined;
      refresh();
    }, 40);
  }
  const subscription = windowChanges
    ? windowChanges.onDidChange(schedule)
    : services.broadcastService.onMessage(message => {
        if (message.channel === "state:projects") schedule();
      });
  refresh();
  return () => {
    subscription.dispose();
    clearTimeout(scheduled);
    invalidate();
  };
}
