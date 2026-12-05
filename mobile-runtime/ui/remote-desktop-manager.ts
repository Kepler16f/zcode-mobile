/**
 * 端侧远程桌面管理器：
 * - 复用本机 `zcodejwttoken` 直连官方 4.0.0 Relay（零重登、无独立网页跳转）；
 * - 管理已保存桌面设备（展示元信息落 localStorage，sid 加密落 Keystore）与账号在线设备发现；
 * - 维持持久连接，支持本机 ⇄ 远程桌面无感瞬切、断线重连与旧 sid 自动换新。
 */
import { ChannelClient } from "@zcode/rpc";
import { RemoteServiceAccess } from "@zcode/client";
import type { ICredentialService, IOAuthService, IServiceAccessor } from "@zcode/services";
import type { IPlatformService, Locale } from "@zcode/shared";
import type { MobileApiClient } from "./oauth.js";
import {
  DEFAULT_RELAY_HTTP_ORIGIN,
  RemoteRelayClient,
  RemoteRelayError,
  fetchAccountRemoteDevices,
  parseRemoteControlRelayUrl,
  requestRemoteRelayToken,
  type AccountRemoteDeviceRecord,
  type RemoteBootstrapResult,
  type RemoteRelayFailure,
  type RemoteRelayFailureReason,
  type RemoteRelayTransportState,
  type RemoteWorkspaceBridgeDescriptor,
  type RemoteWorkspaceEntry,
  type RemoteWorkspaceListResult,
} from "./remote-relay-transport.js";
import { RemoteRelayRpcProtocol } from "./remote-rpc-protocol.js";
import { openRemoteControlSession, scanRemoteControlQr } from "./remote-control.js";
import type {
  MobileRemoteConnectionStatus,
  MobileRemoteDeviceSummary,
  MobileTargetController,
  MobileTargetMode,
  MobileTargetSnapshot,
} from "@/settings/mobileTargetController.js";

const SAVED_DEVICES_KEY_V2 = "zcode-mobile.remote-devices.v2";
const LEGACY_DEVICES_KEY_V1 = "zcode-mobile.remote-devices.v1";
const HIDDEN_DEVICES_KEY = "zcode-mobile.remote-devices.hidden.v1";
const SID_CRED_PREFIX = "mobile:remote-control:sid:";
const LEGACY_URL_CRED_PREFIX = "mobile:remote-control:url:";
const MAX_SAVED_DEVICES = 12;

interface SavedDeviceRecord {
  key: string;
  name: string;
  mid: string | null;
  platform: string | null;
  appVersion: string | null;
  lastConnectedAt: number;
  passHash?: string;
}

interface ActiveRemoteSession {
  deviceKey: string;
  deviceSid: string;
  deviceMid?: string;
  passHash?: string;
  terminalClientSessionId: string;
  relay: RemoteRelayClient;
  protocol: RemoteRelayRpcProtocol | null;
  client: ChannelClient | null;
  services: IServiceAccessor | null;
  platform: IPlatformService | null;
  bridge: RemoteWorkspaceBridgeDescriptor | null;
  workspaces: RemoteWorkspaceEntry[];
  activeWorkspaceKey: string | null;
  activeTaskId: string | null;
  desktopAppVersion?: string;
  status: MobileRemoteConnectionStatus;
  errorMessage: string | null;
  bridgeGen: number;
  recovering: boolean;
  recoveryId?: string;
  pendingBridgeSessionId?: string;
  pendingEarlyFrames?: Record<string, unknown>[];
}

export interface ActiveRemoteRenderBundle {
  deviceKey: string;
  deviceName: string;
  status: MobileRemoteConnectionStatus;
  errorMessage: string | null;
  services: IServiceAccessor | null;
  platform: IPlatformService | null;
  bridge: RemoteWorkspaceBridgeDescriptor | null;
  workspaces: RemoteWorkspaceEntry[];
}

export interface MobileRemoteDesktopManagerOptions {
  apiClient: MobileApiClient;
  credentialService: ICredentialService | null;
  oauthService: IOAuthService | null;
  localPlatform: IPlatformService;
  deviceId: string;
  relayOrigin?: string;
  relayWsUrl?: string;
  WebSocketCtor?: typeof WebSocket;
}

function makeRequestId(prefix: string): string {
  const rand = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}-${rand}`;
}

function sanitizeErrorDetail(rawMessage?: string): string {
  const cleaned = rawMessage
    ?.replace(/([?&](?:token|sid|hash|authorization)=)[^&\s]+/gi, "$1***")
    .replace(/\bBearer\s+\S+/gi, "Bearer ***")
    .trim();
  if (!cleaned) return "";
  return cleaned.length > 120 ? `${cleaned.slice(0, 120)}…` : cleaned;
}

function mapFailureMessage(reason: RemoteRelayFailureReason, rawMessage?: string): string {
  const detail = sanitizeErrorDetail(rawMessage);
  const withDetail = (base: string) =>
    detail && detail !== reason && !base.includes(detail) ? `${base}（${detail}）` : base;
  switch (reason) {
    case "auth-required":
      return withDetail("请先在本机登录 ZCode 账号以同步桌面设备");
    case "device-not-owned":
      return withDetail("该桌面设备不属于当前登录的 ZCode 账号，请确认两边登录同一账号");
    case "session-not-found":
    case "session-expired":
      return withDetail("远程会话已失效，请在桌面端确认开启远程控制后重连");
    case "session-conflict":
      return withDetail("该桌面已被另一台移动设备接管");
    case "desktop-disconnected":
      return withDetail("电脑端 ZCode 已离线或已关闭");
    case "workspace-closed":
      return withDetail("电脑端暂无打开的工作区，请先在桌面端打开一个工作区");
    case "invalid-mobile-connection":
      return withDetail("远程连接参数无效，请重新扫描桌面二维码");
    case "desktop-bootstrap-timeout":
      return withDetail("电脑端响应超时，请确认桌面 ZCode 未休眠");
    case "relay-unavailable":
      return withDetail("无法连接远程中转服务，请检查手机网络");
    default:
      return detail || "远程连接失败";
  }
}

function toConnectionStatus(state: RemoteRelayTransportState): MobileRemoteConnectionStatus {
  switch (state) {
    case "connecting":
    case "authenticating":
    case "waiting":
    case "reconnecting":
    case "paired":
      return state;
    case "error":
    case "kicked":
      return "error";
    default:
      return "disconnected";
  }
}

function workspaceKeyOf(item: Pick<RemoteWorkspaceEntry, "workspacePath" | "workspaceIdentity">): string {
  return item.workspaceIdentity?.trim() || item.workspacePath;
}

const DEFAULT_CONVERSATION_WORKSPACE_RE = /(?:^|[\\/])\.zcode[\\/]workspace[\\/]default[\\/]?$/i;

function isDefaultConversationWorkspacePath(workspacePath?: string | null): boolean {
  return Boolean(workspacePath && DEFAULT_CONVERSATION_WORKSPACE_RE.test(workspacePath.trim()));
}

function normalizeRemoteWorkspaceEntries(entries: RemoteWorkspaceEntry[]): RemoteWorkspaceEntry[] {
  return entries.map((entry) => {
    if (
      entry.workspacePurpose === "conversation" ||
      isDefaultConversationWorkspacePath(entry.workspacePath)
    ) {
      return entry.workspacePurpose === "conversation"
        ? entry
        : { ...entry, workspacePurpose: "conversation" as const };
    }
    return entry;
  });
}

function isUnbridgedChannelError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /unknown channel|channel .* not found|no channel|not implemented|not supported|unsupported|EUNSUPPORTED/i.test(
    msg,
  );
}

const OPTIONAL_REMOTE_SERVICE_FALLBACKS: Record<string, Record<string, (...args: unknown[]) => unknown>> = {
  hooksService: {
    loadHooks: () => ({ hooks: [], hooksEnabled: false }),
    saveHooks: () => undefined,
  },
  memoryService: {
    loadMemory: () => ({ memory: null }),
    listProjectMemories: () => [],
  },
  botsService: {
    syncAppRuntimePreferences: () => undefined,
    listBots: () => [],
  },
  cuaPermissionService: {
    getStatus: () => ({ available: false }),
  },
  fileWatcherService: {
    watch: () => ({ dispose() {} }),
  },
  onboardingRecordService: {
    get: () => null,
    update: () => undefined,
  },
  clientConfigService: {
    getSnapshot: () => ({
      pluginStoreOrder: null,
      zsrcUrl: null,
      uiPluginRecommendations: [],
      draftModelMigration: null,
    }),
  },
  clientScenesService: {
    list: () => ({ code: 0, msg: "", data: [] }),
  },
  codingPlanSubscriptionService: {
    getSnapshot: () => null,
  },
  usageStatsService: {
    getSnapshot: () => null,
  },
  offPeakTaskService: {
    list: () => [],
    getEligibility: () => ({ eligible: false }),
  },
  skillsService: {
    list: () => ({
      skills: [],
      capability: { userScopeAvailable: false, userScopeReason: "desktop_only" },
      diagnostics: [],
    }),
    buildPromptContext: (arg: unknown) => ({
      prompt: (arg as { prompt?: string } | null)?.prompt ?? "",
      activatedSkillNames: [],
    }),
  },
  commandsService: {
    list: () => ({
      commands: [],
      userCommands: [],
      pluginCommands: [],
      capability: { userScopeAvailable: false, userScopeReason: "desktop_only" },
    }),
    setCommandEnabled: () => undefined,
  },
  subagentsService: {
    list: () => ({ agents: [], capability: { supported: false } }),
  },
  pluginsService: {
    list: () => [],
  },
  pluginManagementService: {
    getSnapshot: () => ({
      plugins: [],
      diagnostics: [],
      marketplaces: [],
      availablePlugins: [],
      installedPlugins: [],
      restorableBuiltins: [],
    }),
  },
  settingsSyncService: {
    getStatus: () => null,
  },
  skillSyncService: {
    getStatus: () => null,
  },
  mcpSyncService: {
    getStatus: () => null,
  },
  pluginSyncService: {
    getStatus: () => null,
  },
  feedbackService: {
    submit: () => undefined,
  },
};

function wrapRemoteServiceProxy(serviceName: string, rawService: unknown): unknown {
  if (!rawService || (typeof rawService !== "object" && typeof rawService !== "function")) {
    return rawService;
  }
  const fallbacks = OPTIONAL_REMOTE_SERVICE_FALLBACKS[serviceName];
  return new Proxy(rawService as Record<string, unknown>, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof prop !== "string" || typeof value !== "function") {
        return value;
      }
      if (/^onDynamic[A-Z]/.test(prop)) {
        return (...args: unknown[]) => {
          try {
            const sub = (value as (...a: unknown[]) => unknown).apply(target, args);
            if (typeof sub === "function") {
              return (listener: unknown) => {
                try {
                  return (sub as (l: unknown) => unknown)(listener);
                } catch {
                  return { dispose() {} };
                }
              };
            }
            return sub;
          } catch {
            return () => ({ dispose() {} });
          }
        };
      }
      if (/^on[A-Z]/.test(prop)) {
        return (...args: unknown[]) => {
          try {
            return (value as (...a: unknown[]) => unknown).apply(target, args);
          } catch {
            return { dispose() {} };
          }
        };
      }
      if (fallbacks) {
        return (...args: unknown[]) => {
          try {
            const res = (value as (...a: unknown[]) => unknown).apply(target, args);
            if (res && typeof (res as Promise<unknown>).then === "function") {
              return (res as Promise<unknown>).catch((err) => {
                if (isUnbridgedChannelError(err)) {
                  const fb = fallbacks[prop];
                  return fb ? fb(...args) : undefined;
                }
                throw err;
              });
            }
            return res;
          } catch (err) {
            if (isUnbridgedChannelError(err)) {
              const fb = fallbacks[prop];
              return Promise.resolve(fb ? fb(...args) : undefined);
            }
            throw err;
          }
        };
      }
      return value;
    },
  });
}

function selectInitialWorkspace(bootstrap: RemoteBootstrapResult): {
  workspaceKey: string;
  taskId?: string;
  canBridge: boolean;
} | null {
  const bridgeable = bootstrap.workspaces.filter(
    (w) => w.kind !== "remote" || Boolean(w.workspaceIdentity && w.remoteSessionId),
  );
  const bridgeableSet = new Set(bridgeable.map(workspaceKeyOf));
  const preferred = bootstrap.mobileViewState ?? bootstrap.initialViewState;
  if (preferred?.activeWorkspaceKey && bridgeableSet.has(preferred.activeWorkspaceKey)) {
    return {
      workspaceKey: preferred.activeWorkspaceKey,
      ...(preferred.activeTaskId ? { taskId: preferred.activeTaskId } : {}),
      canBridge: true,
    };
  }
  const first = bridgeable[0] ?? bootstrap.workspaces[0];
  if (!first) return null;
  return {
    workspaceKey: workspaceKeyOf(first),
    canBridge: bridgeableSet.has(workspaceKeyOf(first)),
  };
}

function createRemoteSafeServiceAccessor(
  rawAccess: RemoteServiceAccess,
  bridge: RemoteWorkspaceBridgeDescriptor,
): IServiceAccessor {
  type WindowCtrl = NonNullable<IServiceAccessor["windowControllerService"]>;
  // 确保缺失的远端桌面可选通道（例如老桌面未注册某个新通道）不会导致 UI 订阅崩溃。
  const safeWindowController = new Proxy(rawAccess.windowControllerService as WindowCtrl, {
    get(target, prop, receiver) {
      if (prop === "listTaskList") {
        return async (query: Parameters<WindowCtrl["listTaskList"]>[0]) => {
          try {
            return await target.listTaskList(query);
          } catch {
            // 降级：部分远控桥未直接暴露 windowControllerService 时改由 zcodeTaskService 回源。
            const items = await rawAccess.zcodeTaskService.listTasks({
              workspacePath: bridge.workspacePath,
              ...(bridge.workspaceIdentity ? { workspaceIdentity: bridge.workspaceIdentity } : {}),
            });
            return { items, total: items.length, hasMore: false };
          }
        };
      }
      if (prop === "onDynamicControllerFrame") {
        return () => (listener: (frame: unknown) => void) => {
          try {
            return target.onDynamicControllerFrame()(listener as never);
          } catch {
            return { dispose() {} };
          }
        };
      }
      if (prop === "subscribeControllerV4") {
        return async (params: Parameters<WindowCtrl["subscribeControllerV4"]>[0]) => {
          try {
            return await target.subscribeControllerV4(params);
          } catch {
            return {
              ack: {
                subscriptionId: "fallback-noop",
                mode: "snapshot" as const,
                logEpoch: "fallback",
              },
            };
          }
        };
      }
      if (prop === "unsubscribeControllerV4") {
        return async (params: Parameters<WindowCtrl["unsubscribeControllerV4"]>[0]) => {
          try {
            await target.unsubscribeControllerV4(params);
          } catch {
            // ignore
          }
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });

  const wrappedCache = new Map<string, unknown>();
  return new Proxy(rawAccess as unknown as Record<string, unknown>, {
    get(target, prop, receiver) {
      if (prop === "windowControllerService") return safeWindowController;
      if (typeof prop === "string") {
        if (wrappedCache.has(prop)) return wrappedCache.get(prop);
        const raw = Reflect.get(target, prop, receiver);
        const wrapped = wrapRemoteServiceProxy(prop, raw);
        wrappedCache.set(prop, wrapped);
        return wrapped;
      }
      return Reflect.get(target, prop, receiver);
    },
  }) as unknown as IServiceAccessor;
}

const PROXIED_PLATFORM_METHODS = new Set([
  "isDockerAvailable",
  "listWSLDistros",
  "listDockerContainers",
  "listSSHConfigAliases",
  "loadMcpFromUserDirectory",
  "saveMcpToUserDirectory",
  "migrateLegacyCommonMcp",
]);

function createRemotePlatformProxy(
  localPlatform: IPlatformService,
  relay: RemoteRelayClient,
): IPlatformService {
  const callRemotePlatform = async (method: string, args: unknown[]): Promise<unknown> => {
    const requestId = makeRequestId("platform");
    const reply = await relay.requestAppPayload(
      { zcode_type: "platform-request", requestId, method, args },
      (p): p is Record<string, unknown> =>
        p.zcode_type === "platform-response" && p.requestId === requestId && p.method === method,
      12_000,
    );
    if (reply.success !== true) {
      throw new Error(typeof reply.error === "string" ? reply.error : `Remote platform ${method} failed`);
    }
    return reply.result;
  };

  return new Proxy(localPlatform, {
    get(target, prop, receiver) {
      if (prop === "supportsBackgroundHighlighting") {
        return false;
      }
      if (prop === "selectDirectory") {
        return () => Promise.resolve(null);
      }
      if (prop === "reportTelemetryEvent" || prop === "reportArmsCustomEvent") {
        return async () => {};
      }
      if (typeof prop === "string" && PROXIED_PLATFORM_METHODS.has(prop)) {
        return (...args: unknown[]) => callRemotePlatform(prop, args);
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

export class MobileRemoteDesktopManager implements MobileTargetController {
  private readonly options: MobileRemoteDesktopManagerOptions;
  private readonly listeners = new Set<() => void>();
  private readonly sessions = new Map<string, ActiveRemoteSession>();

  private savedDevices: SavedDeviceRecord[] = [];
  private hiddenDeviceKeys = new Set<string>();
  private accountDevices = new Map<string, AccountRemoteDeviceRecord>();
  private sidCache = new Map<string, string>();
  private activeMode: MobileTargetMode = "local";
  private activeDeviceKey: string | null = null;
  private needsLocalLogin = false;
  private loadingDevices = false;
  private globalError: string | null = null;
  private disposed = false;
  private lifecycleCleanup: (() => void) | null = null;

  constructor(options: MobileRemoteDesktopManagerOptions) {
    this.options = options;
    this.loadPersistedDevices();
    this.installLifecycleWatchers();
  }

  private emit(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // ignore listener failure
      }
    }
  }

  private loadPersistedDevices(): void {
    try {
      const rawHidden = globalThis.localStorage?.getItem(HIDDEN_DEVICES_KEY);
      if (rawHidden) {
        const parsedHidden = JSON.parse(rawHidden) as unknown;
        if (Array.isArray(parsedHidden)) {
          this.hiddenDeviceKeys = new Set(
            parsedHidden.filter((x): x is string => typeof x === "string" && x.trim().length > 0),
          );
        }
      }
    } catch {
      this.hiddenDeviceKeys = new Set();
    }
    try {
      const rawV2 = globalThis.localStorage?.getItem(SAVED_DEVICES_KEY_V2);
      if (rawV2) {
        const parsed = JSON.parse(rawV2) as unknown;
        if (Array.isArray(parsed)) {
          this.savedDevices = parsed
            .filter(
              (x): x is SavedDeviceRecord =>
                Boolean(x) &&
                typeof x === "object" &&
                typeof (x as SavedDeviceRecord).key === "string" &&
                typeof (x as SavedDeviceRecord).name === "string",
            )
            .slice(0, MAX_SAVED_DEVICES);
          return;
        }
      }
      const rawV1 = globalThis.localStorage?.getItem(LEGACY_DEVICES_KEY_V1);
      if (rawV1) {
        const parsed = JSON.parse(rawV1) as unknown;
        if (Array.isArray(parsed)) {
          this.savedDevices = parsed
            .filter(
              (x): x is { key: string; name: string; mid?: string | null; appVersion?: string | null; lastConnectedAt?: number } =>
                Boolean(x) && typeof x === "object" && typeof (x as { key?: unknown }).key === "string",
            )
            .map((x) => ({
              key: x.key,
              name: x.name || "ZCode Desktop",
              mid: x.mid ?? null,
              platform: null,
              appVersion: x.appVersion ?? null,
              lastConnectedAt: typeof x.lastConnectedAt === "number" ? x.lastConnectedAt : Date.now(),
            }))
            .slice(0, MAX_SAVED_DEVICES);
          this.persistSavedDevices();
        }
      }
    } catch {
      this.savedDevices = [];
    }
  }

  private persistSavedDevices(): void {
    try {
      globalThis.localStorage?.setItem(
        SAVED_DEVICES_KEY_V2,
        JSON.stringify(this.savedDevices.slice(0, MAX_SAVED_DEVICES)),
      );
    } catch {
      // ignore storage errors
    }
  }

  private persistHiddenDevices(): void {
    try {
      globalThis.localStorage?.setItem(
        HIDDEN_DEVICES_KEY,
        JSON.stringify([...this.hiddenDeviceKeys]),
      );
    } catch {
      // ignore storage errors
    }
  }

  private upsertSavedDevice(record: SavedDeviceRecord): void {
    this.savedDevices = [
      record,
      ...this.savedDevices.filter((d) => d.key !== record.key && (!record.mid || d.mid !== record.mid)),
    ].slice(0, MAX_SAVED_DEVICES);
    this.persistSavedDevices();
  }

  private isRecoverableSession(session: ActiveRemoteSession): boolean {
    const relayState = session.relay.getState();
    return (
      relayState === "suspended" ||
      session.status === "paired" ||
      session.status === "waiting" ||
      session.status === "reconnecting" ||
      session.status === "connecting" ||
      session.status === "authenticating"
    );
  }

  private installLifecycleWatchers(): void {
    const doc = globalThis.document;
    const win = globalThis.window;
    if (!doc || !win) return;
    const onVisibility = () => {
      if (doc.visibilityState === "hidden") {
        for (const s of this.sessions.values()) {
          if (this.isRecoverableSession(s)) s.relay.suspend();
        }
      } else {
        for (const s of this.sessions.values()) {
          if (this.isRecoverableSession(s)) void this.recoverSession(s);
        }
      }
    };
    const onOnline = () => {
      for (const s of this.sessions.values()) {
        if (this.isRecoverableSession(s)) void this.recoverSession(s);
      }
    };
    doc.addEventListener("visibilitychange", onVisibility);
    win.addEventListener("online", onOnline);
    win.addEventListener("pageshow", onOnline);
    this.lifecycleCleanup = () => {
      doc.removeEventListener("visibilitychange", onVisibility);
      win.removeEventListener("online", onOnline);
      win.removeEventListener("pageshow", onOnline);
    };
  }

  private async recoverSession(session: ActiveRemoteSession): Promise<void> {
    if (session.recovering || this.disposed) return;
    session.recovering = true;
    try {
      await session.relay.recoverConnection();
      if (session.protocol && !session.protocol.isDegraded()) {
        session.protocol.replayUnacknowledged();
        return;
      }
      await this.bootstrapAndOpenInitialWorkspace(session, session.activeWorkspaceKey ?? undefined, session.activeTaskId ?? undefined);
    } catch {
      // failure listener updates snapshot cleanly
    } finally {
      session.recovering = false;
    }
  }

  private async loadLocalJwt(forceRefresh = false): Promise<string | null> {
    const cred = this.options.credentialService;
    if (forceRefresh && this.options.oauthService) {
      await this.options.oauthService.refreshToken().catch(() => {});
    }
    if (cred) {
      const direct = (await cred.load("zcodejwttoken").catch(() => null))?.trim();
      if (direct) return direct;
      for (const p of ["zai", "bigmodel", "zai_cn"] as const) {
        const alt = (await cred.load(`oauth:${p}:zcode_jwt_token`).catch(() => null))?.trim();
        if (alt) return alt;
      }
    }
    return null;
  }

  private async saveSidToKeystore(deviceKey: string, sid: string): Promise<void> {
    this.sidCache.set(deviceKey, sid);
    await this.options.credentialService?.save?.(`${SID_CRED_PREFIX}${deviceKey}`, sid).catch(() => {});
  }

  private async loadSidForDevice(deviceKey: string, mid: string | null): Promise<string | null> {
    if (mid) {
      const live = Array.from(this.accountDevices.values()).find(
        (d) => d.device_mid === mid && d.online,
      ) ?? Array.from(this.accountDevices.values()).find((d) => d.device_mid === mid);
      if (live?.device_sid) {
        await this.saveSidToKeystore(deviceKey, live.device_sid);
        return live.device_sid;
      }
    }
    const cached = this.sidCache.get(deviceKey);
    if (cached) return cached;
    const cred = this.options.credentialService;
    if (!cred) return null;
    const storedSid = (await cred.load(`${SID_CRED_PREFIX}${deviceKey}`).catch(() => null))?.trim();
    if (storedSid) {
      this.sidCache.set(deviceKey, storedSid);
      return storedSid;
    }
    const legacyUrl = (await cred.load(`${LEGACY_URL_CRED_PREFIX}${deviceKey}`).catch(() => null))?.trim();
    if (legacyUrl) {
      const parsed = parseRemoteControlRelayUrl(legacyUrl);
      if (parsed?.deviceSid) {
        await this.saveSidToKeystore(deviceKey, parsed.deviceSid);
        return parsed.deviceSid;
      }
    }
    return null;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getActiveRenderBundle(): ActiveRemoteRenderBundle | null {
    if (this.activeMode !== "remote" || !this.activeDeviceKey) return null;
    const session = this.sessions.get(this.activeDeviceKey);
    const device = this.getSnapshot().devices.find((d) => d.key === this.activeDeviceKey);
    return {
      deviceKey: this.activeDeviceKey,
      deviceName: device?.name ?? "ZCode Desktop",
      status: session?.status ?? "disconnected",
      errorMessage: session?.errorMessage ?? this.globalError,
      services: session?.services ?? null,
      platform: session?.platform ?? null,
      bridge: session?.bridge ?? null,
      workspaces: session?.workspaces ?? [],
    };
  }

  getSnapshot(): MobileTargetSnapshot {
    const merged = new Map<string, MobileRemoteDeviceSummary>();

    for (const saved of this.savedDevices) {
      const acct = saved.mid
        ? Array.from(this.accountDevices.values()).find((d) => d.device_mid === saved.mid && d.online) ??
          Array.from(this.accountDevices.values()).find((d) => d.device_mid === saved.mid)
        : undefined;
      const session = this.sessions.get(saved.key);
      merged.set(saved.key, {
        key: saved.key,
        name: acct?.meta.name?.trim() || saved.name,
        mid: saved.mid,
        sidPresent: Boolean(this.sidCache.has(saved.key) || acct?.device_sid),
        platform: acct?.meta.platform?.trim() || saved.platform,
        appVersion: acct?.meta.version?.trim() || saved.appVersion,
        online: acct ? acct.online : null,
        saved: true,
        lastConnectedAt: saved.lastConnectedAt,
        status: session?.status ?? "disconnected",
        errorMessage: session?.errorMessage ?? null,
        workspacesCount: session?.workspaces.length ?? 0,
      });
    }

    // 合入当前登录账号下的在线桌面设备（即使此前尚未扫码保存过）；已手动删除的设备保持隐藏直到重新扫码。
    for (const acct of this.accountDevices.values()) {
      const key = `mid:${acct.device_mid}`;
      if (merged.has(key) || this.hiddenDeviceKeys.has(key)) continue;
      const session = this.sessions.get(key);
      merged.set(key, {
        key,
        name: acct.meta.name?.trim() || `Desktop ${acct.device_mid.slice(0, 8)}`,
        mid: acct.device_mid,
        sidPresent: Boolean(acct.device_sid),
        platform: acct.meta.platform?.trim() || null,
        appVersion: acct.meta.version?.trim() || null,
        online: acct.online,
        saved: false,
        lastConnectedAt: null,
        status: session?.status ?? "disconnected",
        errorMessage: session?.errorMessage ?? null,
        workspacesCount: session?.workspaces.length ?? 0,
      });
    }

    const devices = Array.from(merged.values()).sort((a, b) => {
      const rank = (d: MobileRemoteDeviceSummary) =>
        d.status === "paired" ? 3 : d.online ? 2 : d.saved ? 1 : 0;
      return rank(b) - rank(a) || (b.lastConnectedAt ?? 0) - (a.lastConnectedAt ?? 0);
    });

    const activeSession = this.activeDeviceKey ? this.sessions.get(this.activeDeviceKey) : undefined;
    const activeSummary = this.activeDeviceKey
      ? devices.find((d) => d.key === this.activeDeviceKey)
      : undefined;

    return {
      activeMode: this.activeMode,
      activeDeviceKey: this.activeDeviceKey,
      activeDeviceName: activeSummary?.name ?? null,
      activeStatus:
        this.activeMode === "remote" ? (activeSession?.status ?? "disconnected") : "disconnected",
      activeErrorMessage:
        this.activeMode === "remote" ? (activeSession?.errorMessage ?? this.globalError) : null,
      needsLocalLogin: this.needsLocalLogin,
      loadingDevices: this.loadingDevices,
      devices,
      workspaces: activeSession?.workspaces ?? [],
      activeWorkspaceKey: activeSession?.activeWorkspaceKey ?? null,
      activeTaskId: activeSession?.activeTaskId ?? null,
    };
  }

  selectLocal(): void {
    if (this.activeMode === "local") return;
    this.activeMode = "local";
    this.emit();
  }

  async refreshAccountDevices(): Promise<void> {
    if (this.loadingDevices) return;
    this.loadingDevices = true;
    this.emit();
    try {
      let jwt = await this.loadLocalJwt(false);
      if (!jwt) {
        this.needsLocalLogin = true;
        return;
      }
      this.needsLocalLogin = false;
      let list: AccountRemoteDeviceRecord[];
      try {
        list = await fetchAccountRemoteDevices(this.options.apiClient, jwt, {
          origin: this.options.relayOrigin ?? DEFAULT_RELAY_HTTP_ORIGIN,
        });
      } catch (err) {
        if (err instanceof RemoteRelayError && err.reason === "auth-required") {
          jwt = await this.loadLocalJwt(true);
          if (!jwt) {
            this.needsLocalLogin = true;
            return;
          }
          list = await fetchAccountRemoteDevices(this.options.apiClient, jwt, {
            origin: this.options.relayOrigin ?? DEFAULT_RELAY_HTTP_ORIGIN,
          });
        } else {
          throw err;
        }
      }
      this.accountDevices.clear();
      for (const rec of list) {
        this.accountDevices.set(rec.device_sid, rec);
        const key = `mid:${rec.device_mid}`;
        if (rec.online || !this.sidCache.has(key)) {
          await this.saveSidToKeystore(key, rec.device_sid);
        }
      }
    } catch (err) {
      if (err instanceof RemoteRelayError && err.reason === "auth-required") {
        this.needsLocalLogin = true;
      }
    } finally {
      this.loadingDevices = false;
      this.emit();
    }
  }

  async connectDevice(deviceKey: string): Promise<void> {
    this.activeMode = "remote";
    this.activeDeviceKey = deviceKey;
    this.globalError = null;
    this.emit();

    const existing = this.sessions.get(deviceKey);
    if (existing && (existing.status === "paired" || existing.status === "connecting" || existing.status === "authenticating" || existing.status === "waiting" || existing.status === "reconnecting")) {
      return;
    }

    const saved = this.savedDevices.find((d) => d.key === deviceKey);
    const mid = saved?.mid ?? (deviceKey.startsWith("mid:") ? deviceKey.slice(4) : null);
    let acct = mid
      ? Array.from(this.accountDevices.values()).find((d) => d.device_mid === mid && d.online) ??
        Array.from(this.accountDevices.values()).find((d) => d.device_mid === mid)
      : undefined;

    let sid = acct?.device_sid || (await this.loadSidForDevice(deviceKey, mid));
    if (!sid) {
      await this.refreshAccountDevices().catch(() => {});
      acct = mid
        ? Array.from(this.accountDevices.values()).find((d) => d.device_mid === mid && d.online) ??
          Array.from(this.accountDevices.values()).find((d) => d.device_mid === mid)
        : undefined;
      sid = acct?.device_sid || (await this.loadSidForDevice(deviceKey, mid));
    } else {
      // 已有缓存 sid 时直接建连，账号在线列表改为后台刷新，避免切换远程桌面多等一次 HTTP 往返。
      void this.refreshAccountDevices().catch(() => {});
    }
    const name = acct?.meta.name?.trim() || saved?.name || (mid ? `Desktop ${mid.slice(0, 8)}` : "ZCode Desktop");
    if (!sid) {
      const errMsg = this.needsLocalLogin
        ? mapFailureMessage("auth-required")
        : "未找到可用桌面会话，请重新扫描桌面二维码";
      this.globalError = errMsg;
      this.emit();
      return;
    }

    this.upsertSavedDevice({
      key: deviceKey,
      name,
      mid,
      platform: acct?.meta.platform?.trim() || saved?.platform || null,
      appVersion: acct?.meta.version?.trim() || saved?.appVersion || null,
      lastConnectedAt: Date.now(),
      ...(saved?.passHash ? { passHash: saved.passHash } : {}),
    });

    await this.startRelaySession({
      deviceKey,
      deviceSid: sid,
      ...(mid ? { deviceMid: mid } : {}),
      ...(acct?.meta.version || saved?.appVersion
        ? { appVersion: acct?.meta.version || saved?.appVersion || undefined }
        : {}),
      ...(saved?.passHash ? { passHash: saved.passHash } : {}),
    });
  }

  disconnectDevice(deviceKey: string): void {
    const session = this.sessions.get(deviceKey);
    if (session) {
      this.teardownSession(session);
      this.sessions.delete(deviceKey);
    }
    if (this.activeDeviceKey === deviceKey) {
      this.activeMode = "local";
      this.activeDeviceKey = null;
    }
    this.emit();
  }

  async removeSavedDevice(deviceKey: string): Promise<void> {
    this.disconnectDevice(deviceKey);
    const matchedSaved = this.savedDevices.find((d) => d.key === deviceKey);
    const mid = matchedSaved?.mid ?? (deviceKey.startsWith("mid:") ? deviceKey.slice(4) : null);
    this.savedDevices = this.savedDevices.filter(
      (d) => d.key !== deviceKey && (!mid || d.mid !== mid),
    );
    this.persistSavedDevices();
    this.hiddenDeviceKeys.add(deviceKey);
    if (mid) this.hiddenDeviceKeys.add(`mid:${mid}`);
    this.persistHiddenDevices();
    for (const [sid, acct] of this.accountDevices.entries()) {
      if ((mid && acct.device_mid === mid) || `mid:${acct.device_mid}` === deviceKey) {
        this.accountDevices.delete(sid);
      }
    }
    try {
      const rawV1 = globalThis.localStorage?.getItem(LEGACY_DEVICES_KEY_V1);
      if (rawV1) {
        const parsed = JSON.parse(rawV1) as unknown;
        if (Array.isArray(parsed)) {
          const filtered = parsed.filter(
            (x) =>
              x &&
              typeof x === "object" &&
              (x as { key?: unknown }).key !== deviceKey &&
              (!mid || (x as { mid?: unknown }).mid !== mid),
          );
          globalThis.localStorage?.setItem(LEGACY_DEVICES_KEY_V1, JSON.stringify(filtered));
        }
      }
    } catch {
      // ignore legacy v1 cleanup failure
    }
    this.sidCache.delete(deviceKey);
    await this.options.credentialService?.delete?.(`${SID_CRED_PREFIX}${deviceKey}`).catch(() => {});
    await this.options.credentialService?.delete?.(`${LEGACY_URL_CRED_PREFIX}${deviceKey}`).catch(() => {});
    if (mid && `mid:${mid}` !== deviceKey) {
      this.sidCache.delete(`mid:${mid}`);
      await this.options.credentialService?.delete?.(`${SID_CRED_PREFIX}mid:${mid}`).catch(() => {});
      await this.options.credentialService?.delete?.(`${LEGACY_URL_CRED_PREFIX}mid:${mid}`).catch(() => {});
    }
    this.emit();
  }

  async connectByUrl(rawUrl: string): Promise<{ ok: boolean; error?: string; deviceKey?: string }> {
    const parsed = parseRemoteControlRelayUrl(rawUrl);
    if (!parsed) {
      return { ok: false, error: "仅支持官方远程控制链接（https://zcode.z.ai/remote/v4?sid=...）" };
    }
    const key = parsed.deviceMid ? `mid:${parsed.deviceMid}` : `sid:${parsed.deviceSid}`;
    const name =
      parsed.deviceName?.slice(0, 48) ||
      (parsed.deviceMid ? `Desktop ${parsed.deviceMid.slice(0, 8)}` : "ZCode Desktop");

    // 显式扫码/粘贴链接添加设备时解除此前的删除隐藏标记。
    let unhid = this.hiddenDeviceKeys.delete(key);
    if (parsed.deviceMid) {
      unhid = this.hiddenDeviceKeys.delete(`mid:${parsed.deviceMid}`) || unhid;
    }
    if (unhid) this.persistHiddenDevices();

    await this.saveSidToKeystore(key, parsed.deviceSid);
    await this.options.credentialService
      ?.save?.(`${LEGACY_URL_CRED_PREFIX}${key}`, rawUrl.trim())
      .catch(() => {});
    this.upsertSavedDevice({
      key,
      name,
      mid: parsed.deviceMid ?? null,
      platform: null,
      appVersion: parsed.appVersion ?? null,
      lastConnectedAt: Date.now(),
      ...(parsed.passHash ? { passHash: parsed.passHash } : {}),
    });

    this.activeMode = "remote";
    this.activeDeviceKey = key;
    this.globalError = null;
    this.emit();

    await this.startRelaySession({
      deviceKey: key,
      deviceSid: parsed.deviceSid,
      deviceMid: parsed.deviceMid,
      appVersion: parsed.appVersion,
      passHash: parsed.passHash,
    });
    return { ok: true, deviceKey: key };
  }

  async scanAndConnect(): Promise<{
    ok: boolean;
    cancelled?: boolean;
    error?: string;
    deviceKey?: string;
  }> {
    const scan = await scanRemoteControlQr();
    if (scan.cancelled) return { ok: false, cancelled: true };
    if (!scan.ok || !scan.url) {
      return { ok: false, error: scan.error ?? "扫码失败" };
    }
    return this.connectByUrl(scan.url);
  }

  async openWebFallback(deviceKey?: string): Promise<{ ok: boolean; error?: string }> {
    const key = deviceKey ?? this.activeDeviceKey;
    const savedUrl = key
      ? await this.options.credentialService?.load(`${LEGACY_URL_CRED_PREFIX}${key}`).catch(() => null)
      : null;
    const url = savedUrl || "https://zcode.z.ai/remote/v4";
    const dark = globalThis.document?.documentElement?.classList?.contains("dark") ?? true;
    const locale: Locale = /^zh\b/i.test(globalThis.navigator?.language ?? "zh-CN") ? "zh-CN" : "en-US";
    return openRemoteControlSession({
      url,
      credentialService: this.options.credentialService,
      dark,
      locale,
    });
  }

  async retryActiveConnection(): Promise<void> {
    if (!this.activeDeviceKey) return;
    const existing = this.sessions.get(this.activeDeviceKey);
    if (existing) {
      this.teardownSession(existing);
      this.sessions.delete(this.activeDeviceKey);
    }
    await this.connectDevice(this.activeDeviceKey);
  }

  async switchRemoteWorkspace(workspaceKey: string, taskId?: string): Promise<void> {
    if (!this.activeDeviceKey) return;
    const session = this.sessions.get(this.activeDeviceKey);
    if (!session || session.status !== "paired") return;
    try {
      await this.openWorkspaceBridge(session, workspaceKey, taskId);
    } catch (err) {
      const failure: RemoteRelayFailure =
        err instanceof RemoteRelayError
          ? { reason: err.reason, message: err.message }
          : { reason: "unexpected-error", message: String((err as Error)?.message ?? err) };
      session.status = "error";
      session.errorMessage = mapFailureMessage(failure.reason, failure.message);
      this.emit();
    }
  }

  private async startRelaySession(params: {
    deviceKey: string;
    deviceSid: string;
    deviceMid?: string;
    appVersion?: string;
    passHash?: string;
  }): Promise<void> {
    const prev = this.sessions.get(params.deviceKey);
    if (prev) {
      this.teardownSession(prev);
      this.sessions.delete(params.deviceKey);
    }

    const session: ActiveRemoteSession = {
      deviceKey: params.deviceKey,
      deviceSid: params.deviceSid,
      deviceMid: params.deviceMid,
      passHash: params.passHash,
      terminalClientSessionId: makeRequestId("terminal-page"),
      relay: null as unknown as RemoteRelayClient,
      protocol: null,
      client: null,
      services: null,
      platform: null,
      bridge: null,
      workspaces: [],
      activeWorkspaceKey: null,
      activeTaskId: null,
      status: "connecting",
      errorMessage: null,
      bridgeGen: 0,
      recovering: false,
    };

    const relay = new RemoteRelayClient({
      relayWsUrl: this.options.relayWsUrl,
      WebSocketCtor: this.options.WebSocketCtor,
      deviceSid: params.deviceSid,
      deviceMid: params.deviceMid,
      appVersion: params.appVersion,
      passHash: params.passHash,
      getToken: params.passHash
        ? undefined
        : async (signal) => {
            let jwt = await this.loadLocalJwt(false);
            if (!jwt) {
              this.needsLocalLogin = true;
              throw new RemoteRelayError("auth-required", false, "请先在本机登录 ZCode 账号");
            }
            try {
              return await requestRemoteRelayToken(this.options.apiClient, jwt, {
                origin: this.options.relayOrigin ?? DEFAULT_RELAY_HTTP_ORIGIN,
                signal,
              });
            } catch (err) {
              if (err instanceof RemoteRelayError && err.reason === "auth-required") {
                jwt = await this.loadLocalJwt(true);
                if (jwt) {
                  return requestRemoteRelayToken(this.options.apiClient, jwt, {
                    origin: this.options.relayOrigin ?? DEFAULT_RELAY_HTTP_ORIGIN,
                    signal,
                  });
                }
                this.needsLocalLogin = true;
              }
              throw err;
            }
          },
      onRawTransportPayload: (payload) => {
        const rec =
          payload && typeof payload === "object" ? (payload as Record<string, unknown>) : null;
        if (
          rec &&
          session.protocol &&
          rec.bridgeSessionId === session.protocol.getBridgeSessionId()
        ) {
          return session.protocol.acceptPayload(payload);
        }
        if (
          rec &&
          session.pendingBridgeSessionId &&
          rec.bridgeSessionId === session.pendingBridgeSessionId &&
          (rec.zcode_type === "rpc-frame" || rec.zcode_type === "rpc-frame-ack")
        ) {
          (session.pendingEarlyFrames ??= []).push(rec);
          return true;
        }
        return session.protocol?.acceptPayload(payload) ?? false;
      },
      onRawTransportFault: (reasonCode) => session.protocol?.markDegraded(reasonCode),
      onAppPayload: (payload) => {
        if (payload.zcode_type === "workspace-list-updated" && payload.result && typeof payload.result === "object") {
          const result = payload.result as RemoteWorkspaceListResult;
          session.workspaces = Array.isArray(result.workspaces)
            ? normalizeRemoteWorkspaceEntries(result.workspaces)
            : session.workspaces;
          this.emit();
          return;
        }
        if (
          (payload.zcode_type === "bridge-degraded" || payload.zcode_type === "workspace-bridge-error") &&
          payload.bridgeSessionId === session.protocol?.getBridgeSessionId()
        ) {
          session.protocol?.markDegraded("remote.rpcFrame.bridgeDegraded");
          void this.recoverSession(session);
        }
      },
      onStateChange: (state) => {
        session.status = toConnectionStatus(state);
        if (state === "paired") {
          session.errorMessage = null;
          if (!session.bridge || session.protocol?.isDegraded()) {
            void this.bootstrapAndOpenInitialWorkspace(session);
          }
        }
        this.emit();
      },
      onSendReady: () => {
        if (session.protocol && !session.protocol.isDegraded()) {
          session.protocol.replayUnacknowledged();
        }
      },
      onFailure: (failure) => {
        void this.handleSessionFailure(session, failure);
      },
    });

    session.relay = relay;
    this.sessions.set(params.deviceKey, session);
    relay.start();
    this.emit();
  }

  private async handleSessionFailure(session: ActiveRemoteSession, failure: RemoteRelayFailure): Promise<void> {
    if (failure.reason === "auth-required") {
      this.needsLocalLogin = true;
    }
    // 若旧 sid 失效但同 mid 设备在线提供了新 sid，则自动换 sid 无感重连一次。
    if (
      session.deviceMid &&
      (failure.reason === "desktop-disconnected" ||
        failure.reason === "invalid-mobile-connection" ||
        failure.reason === "session-not-found")
    ) {
      await this.refreshAccountDevices().catch(() => {});
      const replacement = Array.from(this.accountDevices.values()).find(
        (d) => d.device_mid === session.deviceMid && d.online && d.device_sid !== session.deviceSid,
      );
      if (replacement) {
        await this.saveSidToKeystore(session.deviceKey, replacement.device_sid);
        await this.startRelaySession({
          deviceKey: session.deviceKey,
          deviceSid: replacement.device_sid,
          deviceMid: session.deviceMid,
          appVersion: replacement.meta.version ?? undefined,
          passHash: session.passHash,
        });
        return;
      }
    }
    session.status = "error";
    session.errorMessage = mapFailureMessage(failure.reason, failure.message);
    this.emit();
  }

  private async bootstrapAndOpenInitialWorkspace(
    session: ActiveRemoteSession,
    preferredWorkspaceKey?: string,
    preferredTaskId?: string,
  ): Promise<void> {
    try {
      const reqId = makeRequestId("bootstrap");
      const reply = await session.relay.requestAppPayload(
        {
          zcode_type: "bootstrap-request",
          requestId: reqId,
          terminalClientSessionId: session.terminalClientSessionId,
        },
        (p): p is Record<string, unknown> => p.zcode_type === "bootstrap-response" && p.requestId === reqId,
        12_000,
      );
      const bootstrap = reply.result as RemoteBootstrapResult | undefined;
      if (!bootstrap || !Array.isArray(bootstrap.workspaces)) {
        throw new RemoteRelayError("unexpected-error", false, "桌面端工作区数据无效");
      }
      session.workspaces = normalizeRemoteWorkspaceEntries(bootstrap.workspaces);
      session.desktopAppVersion = bootstrap.desktopAppVersion;

      const target = preferredWorkspaceKey
        ? {
            workspaceKey: preferredWorkspaceKey,
            ...(preferredTaskId ? { taskId: preferredTaskId } : {}),
            canBridge: true,
          }
        : selectInitialWorkspace(bootstrap);

      if (!target || !target.canBridge) {
        session.status = "error";
        session.errorMessage = mapFailureMessage("workspace-closed");
        this.emit();
        return;
      }

      await this.openWorkspaceBridge(session, target.workspaceKey, target.taskId);
    } catch (err) {
      const failure: RemoteRelayFailure =
        err instanceof RemoteRelayError
          ? { reason: err.reason, message: err.message }
          : { reason: "unexpected-error", message: String((err as Error)?.message ?? err) };
      session.status = "error";
      session.errorMessage = mapFailureMessage(failure.reason, failure.message);
      this.emit();
    }
  }

  private async openWorkspaceBridge(
    session: ActiveRemoteSession,
    workspaceKey: string,
    taskId?: string,
  ): Promise<void> {
    const bridgeSessionId = makeRequestId("bridge");
    const requestId = makeRequestId("workspace-bridge");
    const bridgeGeneration = ++session.bridgeGen;
    session.pendingBridgeSessionId = bridgeSessionId;
    session.pendingEarlyFrames = [];
    const reply = await session.relay.requestAppPayload(
      {
        zcode_type: "workspace-bridge-open",
        terminalClientSessionId: session.terminalClientSessionId,
        requestId,
        bridgeSessionId,
        bridgeGeneration,
        ...(session.recoveryId ? { recoveryId: session.recoveryId } : {}),
        workspaceKey,
        ...(taskId ? { taskId } : {}),
      },
      (p): p is Record<string, unknown> =>
        p.zcode_type === "workspace-bridge-ready" && p.bridgeSessionId === bridgeSessionId,
      15_000,
    );

    const rawBridge = reply.bridge as RemoteWorkspaceBridgeDescriptor | undefined;
    if (!rawBridge || typeof rawBridge.workspacePath !== "string") {
      throw new RemoteRelayError("unexpected-error", false, "建立工作区桥接失败");
    }
    const matchedWs = session.workspaces.find(
      (ws) =>
        workspaceKeyOf(ws) === rawBridge.workspaceKey ||
        ws.workspacePath === rawBridge.workspacePath,
    );
    const resolvedPurpose =
      rawBridge.workspacePurpose === "conversation" ||
      matchedWs?.workspacePurpose === "conversation" ||
      isDefaultConversationWorkspacePath(rawBridge.workspacePath)
        ? ("conversation" as const)
        : (rawBridge.workspacePurpose ?? matchedWs?.workspacePurpose);
    const bridge: RemoteWorkspaceBridgeDescriptor = resolvedPurpose
      ? { ...rawBridge, workspacePurpose: resolvedPurpose }
      : rawBridge;
    session.recoveryId = undefined;

    const rpcProtocol = new RemoteRelayRpcProtocol({
      bridgeSessionId: bridge.bridgeSessionId,
      bridgeGeneration: bridge.bridgeGeneration,
      recoveryId: bridge.recoveryId,
      measureFrameBytes: (frame) => session.relay.measurePayloadBytes(frame),
      sendFrame: (frame) => {
        const res = session.relay.sendPayloadResult(frame);
        if (res.kind === "oversize") {
          throw new Error("remote.rpcFrame.envelopeTooLarge");
        }
        return res.kind === "sent";
      },
    });
    rpcProtocol.onDegraded(() => {
      if (session.protocol === rpcProtocol) {
        session.recoveryId = makeRequestId("recovery");
        void this.recoverSession(session);
      }
    });

    const channelClient = new ChannelClient(rpcProtocol.protocol);
    const rawServices = new RemoteServiceAccess(channelClient);
    const services = createRemoteSafeServiceAccessor(rawServices, bridge);
    const platform = createRemotePlatformProxy(this.options.localPlatform, session.relay);

    const prevProtocol = session.protocol;
    const prevClient = session.client;
    const earlyFrames =
      session.pendingBridgeSessionId === bridge.bridgeSessionId
        ? (session.pendingEarlyFrames ?? [])
        : [];
    session.pendingBridgeSessionId = undefined;
    session.pendingEarlyFrames = undefined;
    session.protocol = rpcProtocol;
    session.client = channelClient;
    session.services = services;
    session.platform = platform;
    session.bridge = bridge;
    session.activeWorkspaceKey = bridge.workspaceKey;
    session.activeTaskId = bridge.initialTaskId ?? taskId ?? null;

    prevClient?.dispose();
    prevProtocol?.dispose();

    for (const frame of earlyFrames) {
      rpcProtocol.acceptPayload(frame);
    }

    session.relay.sendPayload({
      zcode_type: "mobile-view-state-update",
      viewState: {
        activeWorkspaceKey: bridge.workspaceKey,
        ...(bridge.initialTaskId ? { activeTaskId: bridge.initialTaskId } : {}),
        updatedAt: Date.now(),
      },
      deviceInfo: {
        platform: "android",
        version: session.desktopAppVersion ?? "4.0.0",
        name: "aZCode",
        updatedAt: Date.now(),
      },
    });
    this.emit();
  }

  private teardownSession(session: ActiveRemoteSession): void {
    session.client?.dispose();
    session.client = null;
    session.protocol?.dispose();
    session.protocol = null;
    session.relay.dispose();
  }

  dispose(): void {
    this.disposed = true;
    this.lifecycleCleanup?.();
    this.lifecycleCleanup = null;
    for (const s of this.sessions.values()) {
      this.teardownSession(s);
    }
    this.sessions.clear();
    this.listeners.clear();
  }
}
