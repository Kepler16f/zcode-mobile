import { useState } from "react";
import { ChevronRight, Folder, FolderOpen, MessageSquare } from "lucide-react";
import { TID_WORKSPACE_LIST } from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type {
  MobileRemoteProjectDirectory,
  MobileRemoteProjectTarget,
  MobileRemoteProjectTask,
} from "./mobileTargetController.js";

type OpenTarget = (target: MobileRemoteProjectTarget) => Promise<void>;
type TaskSort = "created" | "updated";
const PAGE_SIZE = 20;

function projectKey(hostId: string, projectId: string | null): string {
  return JSON.stringify([hostId, projectId]);
}

export function MobileRemoteTaskList({ tasks, sortBy, onOpen }: {
  tasks: MobileRemoteProjectTask[];
  sortBy: TaskSort;
  onOpen: OpenTarget;
}) {
  const { intl } = useZCodeIntl();
  const [limit, setLimit] = useState(PAGE_SIZE);
  const sortField = sortBy === "created" ? "createdAt" : "updatedAt";
  const ordered = [...tasks].sort((a, b) => b[sortField] - a[sortField]);
  return (
    <ul>
      {ordered.slice(0, limit).map((task) => {
        const key = JSON.stringify([task.hostId, task.workspaceIdentity?.trim() || task.workspacePath, task.taskId]);
        return (
          <li key={key}>
            <Button
              type="button"
              variant="ghost"
              data-task-item-key={key}
              title={task.title}
              className="w-full justify-start gap-2 px-2 text-ui-base font-normal"
              onClick={() => void onOpen(task).catch(() => toast(intl.formatMessage({ id: "mobileRemoteControl.openFailed" })))}
            >
              <MessageSquare className="size-3.5 shrink-0 text-foreground-subtle" />
              <span className="truncate">{task.title}</span>
            </Button>
          </li>
        );
      })}
      {ordered.length > limit ? (
        <li>
          <Button type="button" variant="ghost" onClick={() => setLimit(limit + PAGE_SIZE)}>
            {intl.formatMessage({ id: "taskList.showMore" })}
          </Button>
        </li>
      ) : null}
    </ul>
  );
}

export function MobileRemoteProjectList({ directory, sortBy, onOpen }: {
  directory: MobileRemoteProjectDirectory;
  sortBy: TaskSort;
  onOpen: OpenTarget;
}) {
  const { intl } = useZCodeIntl();
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const tasksByProject = new Map<string, MobileRemoteProjectTask[]>();
  for (const task of directory.tasks) {
    if (task.projectId === null || task.archived) continue;
    const key = projectKey(task.hostId, task.projectId);
    const group = tasksByProject.get(key);
    if (group) group.push(task);
    else tasksByProject.set(key, [task]);
  }

  return (
    <ul data-testid={TID_WORKSPACE_LIST} className="space-y-1 pb-4">
      {directory.projects.map((project) => {
        const key = projectKey(project.hostId, project.id);
        const open = expanded.has(key);
        return (
          <li key={key} data-remote-project-id={project.id}>
            <div className="flex items-center gap-1">
              <Button type="button" variant="ghost" aria-expanded={open}
                className="min-w-0 flex-1 justify-start gap-2 px-2 text-ui-base"
                onClick={() => setExpanded((previous) => {
                  const next = new Set(previous);
                  if (next.has(key)) next.delete(key);
                  else next.add(key);
                  return next;
                })}>
                <ChevronRight className={open ? "size-3.5 rotate-90" : "size-3.5"} />
                <Folder className="size-3.5 shrink-0" />
                <span className="truncate">{project.name}</span>
              </Button>
              <Button type="button" variant="ghost" size="icon-sm" disabled={project.offline}
                aria-label={intl.formatMessage({ id: "workspace.openWorkspace" })}
                title={intl.formatMessage({ id: project.offline ? "mobileRemoteControl.status.disconnected" : "workspace.openWorkspace" })}
                onClick={() => void onOpen({ projectId: project.id, hostId: project.hostId })
                  .catch(() => toast(intl.formatMessage({ id: "mobileRemoteControl.openFailed" })))}>
                <FolderOpen className="size-3.5" />
              </Button>
            </div>
            {open ? (
              <div className="pl-6">
                <MobileRemoteTaskList tasks={tasksByProject.get(key) ?? []} sortBy={sortBy} onOpen={onOpen} />
              </div>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
