// 已有SAF项目身份保留，文件与Git入口统一投影到经过原生验证的本地目录。
let cachedBridge;
let cachedDeviceGrant;
let cached = {};
let cachedSignature = "{}";
const aliasListeners = new Set();
let resumeListenersArmed = false;

function readSanitizedAliases(bridge) {
  try {
    const raw = JSON.parse(bridge?.localTreeAliases?.() ?? "{}");
    return Object.fromEntries(Object.entries(raw).filter(([from, to]) => /^\/mnt\/[^/]+$/.test(from) &&
      typeof to === "string" && /^\/sdcard(?:\/|$)/.test(to) && !to.split('/').includes('..')));
  } catch {
    return {};
  }
}

function serializeAliases(aliases) {
  const keys = Object.keys(aliases).sort();
  return JSON.stringify(keys.map((k) => [k, aliases[k]]));
}

function notifyAliasListeners(aliases) {
  for (const listener of [...aliasListeners]) {
    try {
      listener(aliases);
    } catch {
      /* 单个监听器失败不影响后续清理 */
    }
  }
}

function currentDeviceGrant() {
  try {
    return globalThis.zcodeDevice?.allFilesGranted?.() === true;
  } catch {
    return false;
  }
}

function armResumeListeners() {
  if (resumeListenersArmed) return;
  resumeListenersArmed = true;
  globalThis.document?.addEventListener?.("visibilitychange", () => {
    if (globalThis.document?.visibilityState === "visible") refreshWorkspaceAliases();
  });
  globalThis.addEventListener?.("focus", () => {
    refreshWorkspaceAliases();
  });
}

export function refreshWorkspaceAliases() {
  const before = cachedSignature;
  const aliases = workspaceAliases(true);
  return { aliases, changed: cachedSignature !== before };
}

export function subscribeWorkspaceAliases(listener) {
  armResumeListeners();
  aliasListeners.add(listener);
  return () => aliasListeners.delete(listener);
}

export function workspaceAliases(refresh = false) {
  armResumeListeners();
  const bridge = globalThis.zcodeWorkspace;
  const deviceGrant = currentDeviceGrant();
  if (refresh || cachedBridge !== bridge || cachedDeviceGrant !== deviceGrant) {
    cachedBridge = bridge;
    cachedDeviceGrant = deviceGrant;
    const next = readSanitizedAliases(bridge);
    const nextSignature = serializeAliases(next);
    const changed = nextSignature !== cachedSignature;
    cached = next;
    cachedSignature = nextSignature;
    if (changed) notifyAliasListeners(cached);
  }
  return cached;
}

export function localWorkspacePath(value) {
  if (typeof value !== 'string' || !value.startsWith('/mnt/') || value.split('/').includes('..')) return value;
  const root = value.split('/').slice(0,3).join('/');
  const target = workspaceAliases()[root];
  return target ? target + value.slice(root.length) : value;
}

/**
 * 工具/会话边界的规范化路径：先投影已升级的 `/mnt/...` 别名，再把主存储别名
 * (`/storage/emulated/0`、`/storage/self/primary`) 收敛为与 `FsBridge.virtual()` 一致的 `/sdcard`。
 */
export function canonicalWorkspacePath(value) {
  const local = localWorkspacePath(value);
  if (typeof local !== "string") return local;
  const parts = [];
  for (const seg of local.replace(/\\/g, "/").split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  const normalized = "/" + parts.join("/");
  for (const prefix of ["/storage/emulated/0", "/storage/self/primary"]) {
    if (normalized === prefix || normalized.startsWith(prefix + "/")) {
      return "/sdcard" + normalized.slice(prefix.length);
    }
  }
  return normalized;
}

export function workspacePathAliases(value) {
  const local = localWorkspacePath(value);
  return [...new Set([local, value, ...Object.entries(workspaceAliases()).flatMap(([from,to]) =>
    local === to || local.startsWith(to+'/') ? [from+local.slice(to.length)] : [])])];
}
