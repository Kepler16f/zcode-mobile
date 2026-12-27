// 移动端文件系统监视服务（桌面 fileWatcherService 的 Android 形态）。
//
// 桌面用 node:fs 的 watch（内核事件）。Android 没有 fs.watch：SAF 树与本地盘都拿不到
// inotify 事件，所以这里用**轮询签名**实现：按固定间隔取一次目录快照（名字 + mtime + 大小），
// 与上一份快照比对，变了才发事件。语义与桌面一致：事件带 dirPath（被监视的目录），
// 只有一个确定变化路径时才带 changedPath，否则调用方按"保守刷新"处理。
//
// 平台代价必须写清楚，否则这份实现会被当成"免费"：
//  - 本地盘：一次 readdir + 一次批量 stat（statMany，1 次 JNI 往返）。旧桥没有 statMany 时
//    退化为逐个 statSync（N 次往返），仍可用但更慢。
//  - SAF 树：一次 readdir + 目录自身 mtime。子文件的**内容**改动检测不到
//    （SAF 每次 stat 约 30-40ms，逐个 stat 会让主线程卡住），只报告增删改名。
//  - 本地递归分批让出主线程，整轮完成后再比较，防止把尚未扫描的文件误报为删除。
// 轮询在页面不可见时暂停：后台还扫树只会耗电发热，正是之前"用一会儿就卡"的来源之一。
import { Emitter, Event, type Event as RpcEvent } from "@zcode/rpc";
import type { FileWatchEvent } from "@zcode/shared";
import * as vfs from "../compat/vfs.mjs";

const POLL_INTERVAL_MS = 5_000;
const SAF_POLL_INTERVAL_MS = 10_000;
const DEBOUNCE_MS = 150;
const STAT_BATCH_SIZE = 128;
const SCAN_BUDGET_MS = 8;
const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  ".gradle",
  "build",
  "dist",
  ".next",
  "target",
  ".venv",
  "__pycache__",
  ".cache",
]);

const RESUME_POLL_DELAY_MS = 1_500;
const SLICE_YIELD_MS = 16;

function yieldSlice(): Promise<void> {
  // 使用真实 16ms 定时片让出主线程，给 Chromium 触摸输入与渲染留出完整帧窗口；
  // 0ms MessageChannel 在 Android WebView 上会抢在输入合成之前连续执行，反而制造唤醒/首屏卡顿。
  return new Promise(resolve => globalThis.setTimeout(resolve, SLICE_YIELD_MS));
}

type Signature = string;

interface Watcher {
  id: string;
  path: string;
  recursive: boolean;
  emitter: Emitter<FileWatchEvent>;
  snapshot: Map<string, Signature>;
  pending: Set<string>;
  debounceTimer: ReturnType<typeof setTimeout> | null;
  resumeTimer: ReturnType<typeof setTimeout> | null;
  timer: ReturnType<typeof setInterval> | null;
  scanning: boolean;
  disposed: boolean;
}

function isSafPath(path: string): boolean {
  return path.startsWith("/mnt/");
}

function statSignature(kind: string, mtimeMs: number, size: number): Signature {
  return `${kind}:${mtimeMs}:${size}`;
}

function childPath(dir: string, name: string): string {
  return dir === "/" ? `/${name}` : `${dir}/${name}`;
}

/** 按时间片继续扫描同一棵树，避免固定目录上限令尾部文件永久失去监视。 */
async function snapshotOfAsync(
  path: string,
  recursive: boolean,
  isCancelled: () => boolean,
): Promise<Map<string, Signature>> {
  const out = new Map<string, Signature>();
  const directories = [path];
  const saf = isSafPath(path);
  let deadline = Date.now() + SCAN_BUDGET_MS;
  while (directories.length && !isCancelled()) {
    if (Date.now() >= deadline) {
      await yieldSlice();
      if (isCancelled()) return out;
      deadline = Date.now() + SCAN_BUDGET_MS;
    }
    const dir = directories.pop()!;
    let names: string[];
    try {
      names = vfs.readdirSync(dir);
    } catch {
      continue;
    }
    for (let start = 0; start < names.length; start += STAT_BATCH_SIZE) {
      if (start > 0 || Date.now() >= deadline) {
        await yieldSlice();
        if (isCancelled()) return out;
        deadline = Date.now() + SCAN_BUDGET_MS;
      }
      const batch = names.slice(start, start + STAT_BATCH_SIZE);
      const paths = batch.map(name => childPath(dir, name));
      const stats = new Map<string, { kind: string; mtimeMs: number; size: number }>();
      if (!saf) {
        try {
          for (const item of vfs.statMany(paths)) {
            if (item.ok && item.exists) stats.set(item.path, item);
          }
        } catch {
          // 老桥没有批量接口，逐个读取时也遵守时间预算。
        }
        if (!stats.size) {
          for (const file of paths) {
            if (Date.now() >= deadline) {
              await yieldSlice();
              if (isCancelled()) return out;
              deadline = Date.now() + SCAN_BUDGET_MS;
            }
            try {
              const st = vfs.statSync(file);
              stats.set(file, {
                kind: st.isSymbolicLink() ? "link" : st.isDirectory() ? "dir" : "file",
                mtimeMs: Number(st.mtimeMs ?? 0),
                size: Number(st.size ?? 0),
              });
            } catch {
              // 枚举后已消失的条目由下一轮复核。
            }
          }
        }
      }
      for (const name of batch) {
        const file = childPath(dir, name);
        const info = stats.get(file);
        out.set(file, info ? statSignature(info.kind, info.mtimeMs, info.size) : "unknown");
        if (recursive && info?.kind === "dir" && !IGNORED_DIRS.has(name)) directories.push(file);
      }
    }
  }
  if (isCancelled()) return out;
  try {
    const st = vfs.statSync(path);
    out.set(path, statSignature("dir", Number(st.mtimeMs ?? 0), 0));
  } catch {
    out.set(path, "missing");
  }
  return out;
}

function diffSnapshots(before: Map<string, Signature>, after: Map<string, Signature>): string[] {
  const changed: string[] = [];
  for (const [path, signature] of after) {
    if (before.get(path) !== signature) changed.push(path);
  }
  for (const path of before.keys()) if (!after.has(path)) changed.push(path);
  return changed;
}

export function createMobileFileWatcherService(options: { pollIntervalMs?: number; onDiagnostic?: (message: string) => void } = {}) {
  const say = options.onDiagnostic ?? (() => {});
  const watchers = new Map<string, Watcher>();
  let nextId = 0;

  function flush(watcher: Watcher): void {
    if (watcher.debounceTimer) clearTimeout(watcher.debounceTimer);
    watcher.debounceTimer = null;
    if (!watcher.pending.size) return;
    const only = watcher.pending.size === 1 ? watcher.pending.values().next().value : undefined;
    watcher.pending.clear();
    watcher.emitter.fire({ dirPath: watcher.path, ...(only ? { changedPath: only } : {}) });
  }

  function applySnapshot(watcher: Watcher, next: Map<string, Signature>): void {
    const changed = diffSnapshots(watcher.snapshot, next);
    watcher.snapshot = next;
    if (!changed.length) return;
    for (const path of changed) watcher.pending.add(path);
    if (watcher.debounceTimer) clearTimeout(watcher.debounceTimer);
    watcher.debounceTimer = setTimeout(() => flush(watcher), DEBOUNCE_MS);
  }

  async function pollAsync(watcher: Watcher): Promise<void> {
    if (watcher.disposed || watcher.scanning) return;
    watcher.scanning = true;
    try {
      const cancelled = () => watcher.disposed || (typeof document !== "undefined" && document.visibilityState === "hidden");
      const next = await snapshotOfAsync(watcher.path, watcher.recursive, cancelled);
      if (cancelled()) return;
      applySnapshot(watcher, next);
    } catch (error) {
      say(`文件监视扫描失败（${watcher.path}）：${String((error as Error)?.message ?? error)}`);
    } finally {
      watcher.scanning = false;
    }
  }

  function start(watcher: Watcher): void {
    if (watcher.timer) clearInterval(watcher.timer);
    const interval =
      options.pollIntervalMs ?? (isSafPath(watcher.path) ? SAF_POLL_INTERVAL_MS : POLL_INTERVAL_MS);
    watcher.timer = setInterval(() => void pollAsync(watcher), interval);
  }

  function stop(watcher: Watcher): void {
    if (watcher.timer) clearInterval(watcher.timer);
    watcher.timer = null;
    if (watcher.resumeTimer) clearTimeout(watcher.resumeTimer);
    watcher.resumeTimer = null;
  }

  function scheduleResumePoll(watcher: Watcher): void {
    if (watcher.disposed) return;
    if (watcher.resumeTimer) clearTimeout(watcher.resumeTimer);
    // 唤醒首帧优先让 UI 渲染与侧栏交互响应，延后 1.5s 再补扫后台期间的文件变动。
    watcher.resumeTimer = setTimeout(() => {
      watcher.resumeTimer = null;
      if (!watcher.disposed) void pollAsync(watcher);
    }, RESUME_POLL_DELAY_MS);
    const unref = (watcher.resumeTimer as unknown as { unref?: () => void })?.unref;
    if (typeof unref === "function") unref.call(watcher.resumeTimer);
  }

  // 页面不可见时停掉轮询：后台继续扫树只会耗电发热。回到前台延后补扫一次，
  // 后台期间的改动及时可见且不抢占唤醒首帧主线程。
  if (typeof document !== "undefined") {
    document.addEventListener?.("visibilitychange", () => {
      const hidden = document.visibilityState === "hidden";
      for (const watcher of watchers.values()) {
        if (hidden) stop(watcher);
        else {
          start(watcher);
          scheduleResumePoll(watcher);
        }
      }
    });
  }

  return {
    async watch(params: { path: string; recursive?: boolean }): Promise<{ id: string }> {
      const path = String(params.path ?? "").trim();
      if (!path.startsWith("/")) throw new Error(`无法监视目录 '${params.path}': 必须是绝对路径`);
      const recursive = params.recursive ?? false;
      const id = String(nextId++);
      const emitter = new Emitter<FileWatchEvent>();
      const watcher: Watcher = {
        id, path, recursive, emitter,
        snapshot: new Map(), pending: new Set(), debounceTimer: null, resumeTimer: null, timer: null,
        scanning: false, disposed: false,
      };
      try {
        // 桌面 fs.watch 对不存在的路径/非目录会直接失败；这里必须同样报错，
        // 否则调用方会拿到一个永远不触发的 watcher id，界面静默不刷新。
        const st = vfs.statSync(path);
        if (!st.isDirectory()) throw new Error("不是目录");
        watcher.snapshot = await snapshotOfAsync(path, recursive, () => watcher.disposed);
      } catch (error) {
        watcher.disposed = true;
        emitter.dispose();
        throw new Error(`无法监视目录 '${params.path}': ${String((error as Error)?.message ?? error)}`);
      }
      watchers.set(id, watcher);
      if (typeof document === "undefined" || document.visibilityState !== "hidden") start(watcher);
      say(`文件监视已启动：${path}${recursive ? "（递归）" : ""}`);
      return { id };
    },

    async unwatch(params: { id: string }): Promise<void> {
      const watcher = watchers.get(params.id);
      if (!watcher) return;
      watcher.disposed = true;
      if (watcher.timer) clearInterval(watcher.timer);
      if (watcher.resumeTimer) clearTimeout(watcher.resumeTimer);
      if (watcher.debounceTimer) clearTimeout(watcher.debounceTimer);
      watcher.emitter.dispose();
      watchers.delete(params.id);
    },

    disposeAll(): void {
      for (const watcher of watchers.values()) {
        watcher.disposed = true;
        if (watcher.timer) clearInterval(watcher.timer);
        if (watcher.resumeTimer) clearTimeout(watcher.resumeTimer);
        if (watcher.debounceTimer) clearTimeout(watcher.debounceTimer);
        watcher.emitter.dispose();
      }
      watchers.clear();
    },

    onDynamicChange(id: string): RpcEvent<FileWatchEvent> {
      const watcher = watchers.get(id);
      // 与桌面同纪律：watcher 已失效时返回空事件，而不是抛错打死订阅链路。
      if (!watcher) return Event.None;
      return watcher.emitter.event;
    },

    /** 页面回到前台时补一次扫描：后台期间的改动立即可见且不阻塞唤醒首帧。 */
    resume(): void {
      for (const watcher of watchers.values()) {
        if (!watcher.timer) start(watcher);
        scheduleResumePoll(watcher);
      }
    },

    /** 供自检与测试直接触发一次扫描。 */
    async tick(): Promise<void> {
      for (const watcher of watchers.values()) await pollAsync(watcher);
    },
  };
}

export type MobileFileWatcherService = ReturnType<typeof createMobileFileWatcherService>;
