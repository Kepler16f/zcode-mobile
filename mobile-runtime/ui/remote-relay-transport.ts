/**
 * Official ZCode 4.0.0 Remote Control Relay Client (HTTP device/token API + WSS relay socket).
 * Connects directly to `wss://zcode.z.ai/api/v1/remote/ws2` (and falls back to legacy `/ws` only for
 * passHash QR codes) using the mobile app's local ZCode JWT (`zcodejwttoken`), eliminating any re-login
 * or separate WebView page.
 */
import type { MobileApiClient } from "./oauth.js";
import { createAndroidRelayWebSocketCtor } from "./native-relay-websocket.js";
import { encodeBase64, isRpcTransportPayload } from "./remote-rpc-protocol.js";

export const DEFAULT_RELAY_HTTP_ORIGIN = "https://zcode.z.ai";
export const DEFAULT_RELAY_WS_URL = "wss://zcode.z.ai/api/v1/remote/ws2";
export const LEGACY_RELAY_WS_URL = "wss://zcode.z.ai/ws";

export type RemoteRelayTransportState =
  | "idle"
  | "connecting"
  | "authenticating"
  | "waiting"
  | "paired"
  | "reconnecting"
  | "suspended"
  | "error"
  | "kicked";

export type RemoteRelayFailureReason =
  | "auth-required"
  | "device-not-owned"
  | "session-not-found"
  | "session-expired"
  | "session-conflict"
  | "workspace-closed"
  | "desktop-disconnected"
  | "invalid-mobile-connection"
  | "desktop-bootstrap-timeout"
  | "connection-recovery-timeout"
  | "relay-unavailable"
  | "unsupported-action"
  | "unexpected-error";

export interface RemoteRelayFailure {
  reason: RemoteRelayFailureReason;
  message?: string;
}

export interface AccountRemoteDeviceRecord {
  device_sid: string;
  device_mid: string;
  online: boolean;
  created_at: number;
  meta: {
    platform?: string;
    version?: string;
    name?: string;
  };
}

export interface ParsedRemoteControlRelayUrl {
  deviceSid: string;
  deviceMid?: string;
  deviceName?: string;
  appVersion?: string;
  passHash?: string;
  timestamp?: number;
}

export class RemoteRelayError extends Error {
  readonly reason: RemoteRelayFailureReason;
  readonly retryable: boolean;

  constructor(reason: RemoteRelayFailureReason, retryable = false, message?: string) {
    super(message ?? reason);
    this.name = "RemoteRelayError";
    this.reason = reason;
    this.retryable = retryable;
  }
}

function toBase64Url(bytes: Uint8Array): string {
  return encodeBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function calculateHmacProof(
  passHash: string,
  nonce: string,
  role: string,
  deviceSid: string,
): Promise<string> {
  const enc = new TextEncoder();
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new RemoteRelayError("unexpected-error", false, "WebCrypto subtle is unavailable");
  }
  const key = await subtle.importKey(
    "raw",
    enc.encode(passHash),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await subtle.sign("HMAC", key, enc.encode(`${nonce}|${role}|${deviceSid}`));
  return toBase64Url(new Uint8Array(sig));
}

export function parseRemoteControlRelayUrl(rawUrl: string): ParsedRemoteControlRelayUrl | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "https:" || parsed.hostname.toLowerCase() !== "zcode.z.ai") {
      return null;
    }
    const sid = parsed.searchParams.get("sid")?.trim();
    if (!sid) return null;
    const mid = parsed.searchParams.get("mid")?.trim() || undefined;
    const name = parsed.searchParams.get("name")?.trim() || undefined;
    const appVersion = parsed.searchParams.get("app_version")?.trim() || undefined;
    const passHash = parsed.searchParams.get("hash")?.trim() || undefined;
    const tsRaw = parsed.searchParams.get("t")?.trim();
    const ts = tsRaw ? Number(tsRaw) : undefined;
    return {
      deviceSid: sid,
      ...(mid ? { deviceMid: mid } : {}),
      ...(name ? { deviceName: name } : {}),
      ...(appVersion ? { appVersion } : {}),
      ...(passHash && ts !== undefined && Number.isFinite(ts)
        ? { passHash, timestamp: ts }
        : {}),
    };
  } catch {
    return null;
  }
}

export async function fetchAccountRemoteDevices(
  apiClient: MobileApiClient,
  jwt: string,
  options: { origin?: string; signal?: AbortSignal } = {},
): Promise<AccountRemoteDeviceRecord[]> {
  const origin = (options.origin ?? DEFAULT_RELAY_HTTP_ORIGIN).replace(/\/$/, "");
  const res = await apiClient.request(`${origin}/api/v1/remote/device`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${jwt}`,
      Accept: "application/json",
    },
    timeoutMs: 15_000,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (res.status === 401) {
    throw new RemoteRelayError("auth-required", false, "账号认证失效，请重新登录");
  }
  if (!res.ok) {
    throw new RemoteRelayError("relay-unavailable", res.status >= 500, `HTTP ${res.status}`);
  }
  let body: { code?: number; msg?: string; data?: unknown };
  try {
    body = (await res.json()) as { code?: number; msg?: string; data?: unknown };
  } catch {
    throw new RemoteRelayError("relay-unavailable", true, "设备列表响应格式无效");
  }
  if (body.code !== 0 || !Array.isArray(body.data)) {
    throw new RemoteRelayError("relay-unavailable", false, body.msg || "获取桌面设备列表失败");
  }
  return body.data.filter(
    (item): item is AccountRemoteDeviceRecord =>
      Boolean(item) &&
      typeof item === "object" &&
      typeof (item as AccountRemoteDeviceRecord).device_sid === "string" &&
      typeof (item as AccountRemoteDeviceRecord).device_mid === "string",
  );
}

export async function requestRemoteRelayToken(
  apiClient: MobileApiClient,
  jwt: string,
  options: { origin?: string; signal?: AbortSignal } = {},
): Promise<string> {
  const origin = (options.origin ?? DEFAULT_RELAY_HTTP_ORIGIN).replace(/\/$/, "");
  const res = await apiClient.request(`${origin}/api/v1/remote/token`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${jwt}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({ role: "terminal" }),
    timeoutMs: 15_000,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (res.status === 401) {
    throw new RemoteRelayError("auth-required", false, "账号认证失效，请重新登录");
  }
  if (!res.ok) {
    throw new RemoteRelayError("relay-unavailable", res.status >= 500, `HTTP ${res.status}`);
  }
  let body: { code?: number; msg?: string; data?: { token?: unknown } };
  try {
    body = (await res.json()) as { code?: number; msg?: string; data?: { token?: unknown } };
  } catch {
    throw new RemoteRelayError("relay-unavailable", true, "远控凭证响应格式无效");
  }
  const token = typeof body.data?.token === "string" ? body.data.token.trim() : "";
  if (body.code !== 0 || !token) {
    throw new RemoteRelayError("relay-unavailable", true, body.msg || "签发远控连接令牌失败");
  }
  return token;
}

export interface RemoteWorkspaceEntry {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  label: string;
  workspacePurpose?: "project" | "conversation";
  kind: "local" | "remote";
  connectionState?: "connected" | "disconnected" | "reconnecting";
  lastConnectionError?: string;
}

export interface RemoteTaskEntry {
  taskId: string;
  title: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  workspaceLabel?: string;
  workspaceKind?: "local" | "remote";
  createdAt: number;
  updatedAt: number;
  provider?: string;
  unreadAt?: number;
  displayStatus?: "idle" | "running" | "completed" | "error";
  pinned?: boolean;
  archived?: boolean;
}

export interface RemoteViewState {
  activeWorkspaceKey?: string;
  activeTaskId?: string;
  updatedAt: number;
}

export interface RemoteBootstrapResult {
  windowControlSessionId: string;
  desktopAppVersion?: string;
  workspaces: RemoteWorkspaceEntry[];
  tasks?: RemoteTaskEntry[];
  initialViewState?: RemoteViewState;
  mobileViewState?: RemoteViewState;
  mobileTaskViewEpoch?: string;
}

export interface RemoteWorkspaceListResult {
  workspaces: RemoteWorkspaceEntry[];
  tasks?: RemoteTaskEntry[];
  activeWorkspaceKey?: string;
  activeTaskId?: string;
}

export interface RemoteWorkspaceBridgeDescriptor {
  terminalOwnerId?: string;
  bridgeSessionId: string;
  bridgeGeneration?: number;
  recoveryId?: string;
  kind: "local" | "remote";
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  workspacePurpose?: "project" | "conversation";
  remoteSessionId?: string;
  initialTaskId?: string;
  capabilities?: { windowProjectDirectory?: true };
}

export interface RemoteRelayClientOptions {
  relayWsUrl?: string;
  deviceSid: string;
  deviceMid?: string;
  appVersion?: string;
  passHash?: string;
  getToken?: (signal: AbortSignal) => Promise<string>;
  WebSocketCtor?: typeof WebSocket;
  heartbeatIntervalMs?: number;
  heartbeatAckTimeoutMs?: number;
  waitingTimeoutMs?: number;
  desktopOfflineGraceMs?: number;
  onRawTransportPayload?: (payload: unknown) => boolean;
  onRawTransportFault?: (reasonCode: string) => void;
  onAppPayload?: (payload: Record<string, unknown>) => void;
  onStateChange?: (state: RemoteRelayTransportState) => void;
  onSendReady?: (info: { kind: "same-socket" | "reconnected-socket" }) => void;
  onFailure?: (failure: RemoteRelayFailure) => void;
}

const MAX_PHYSICAL_BYTES = 1024 * 1024;
const textEncoder = new TextEncoder();

interface PendingAppRequest {
  isMatch: (payload: Record<string, unknown>) => boolean;
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: RemoteRelayFailure) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class RemoteRelayClient {
  private readonly options: RemoteRelayClientOptions;
  private readonly WebSocketCtor: typeof WebSocket;

  private socket: WebSocket | undefined;
  private pairedSocket: WebSocket | undefined;
  private state: RemoteRelayTransportState = "idle";
  private intentionallyClosed = false;
  private authenticated = false;
  private wasPaired = false;
  private hadPairedSession = false;
  private socketGeneration = 0;
  private lastPairedSocketGeneration = 0;
  private reconnectAttempt = 0;
  private lastKickAt: number | undefined;
  private tokenController: AbortController | undefined;
  private handshakeTimer: ReturnType<typeof setTimeout> | undefined;
  private heartbeatTimer: ReturnType<typeof setTimeout> | undefined;
  private heartbeatAckWatchdogTimer: ReturnType<typeof setTimeout> | undefined;
  private waitingTimer: ReturnType<typeof setTimeout> | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private desktopOfflineFailureTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly pairedWaiters = new Set<{
    resolve: () => void;
    reject: (e: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private readonly pendingRequests = new Map<string, PendingAppRequest>();
  private readonly payloadJsonCache = new WeakMap<object, { json: string; bytes: number }>();

  constructor(options: RemoteRelayClientOptions) {
    this.options = options;
    this.WebSocketCtor =
      options.WebSocketCtor ?? createAndroidRelayWebSocketCtor() ?? globalThis.WebSocket;
  }

  getState(): RemoteRelayTransportState {
    return this.state;
  }

  start(): void {
    this.intentionallyClosed = false;
    this.wasPaired = false;
    this.hadPairedSession = false;
    this.reconnectAttempt = 0;
    this.lastPairedSocketGeneration = 0;
    this.setState("connecting");
    void this.connect();
  }

  private async connect(): Promise<void> {
    if (this.intentionallyClosed || this.state === "suspended") return;
    const gen = ++this.socketGeneration;
    this.tokenController?.abort();
    const ac = new AbortController();
    this.tokenController = ac;
    this.authenticated = false;

    try {
      const defaultUrl = this.options.passHash ? LEGACY_RELAY_WS_URL : DEFAULT_RELAY_WS_URL;
      const wsUrl = new URL(this.options.relayWsUrl ?? defaultUrl);
      if (this.options.getToken) {
        const token = await this.options.getToken(ac.signal);
        if (ac.signal.aborted || gen !== this.socketGeneration || this.intentionallyClosed) return;
        wsUrl.searchParams.set("token", token);
      }
      if (this.options.deviceMid?.trim()) {
        wsUrl.searchParams.set("mid", this.options.deviceMid.trim());
      }

      const ws = new this.WebSocketCtor(wsUrl.toString());
      this.socket = ws;
      if (this.handshakeTimer) clearTimeout(this.handshakeTimer);
      this.handshakeTimer = setTimeout(() => this.scheduleReconnect(), 15_000);

      ws.addEventListener("open", () => {
        if (ws !== this.socket) return;
        this.setState("authenticating");
        const isLegacyPassHash = Boolean(this.options.passHash);
        this.sendRaw({
          type: "auth_init",
          ...(isLegacyPassHash ? { role: "terminal" } : {}),
          device_sid: this.options.deviceSid,
          meta: {
            platform: "web",
            version: this.options.appVersion ?? "4.0.0",
            name: "mobile-browser",
          },
          client_ts: isLegacyPassHash ? Date.now() : Math.floor(Date.now() / 1000),
        });
      });

      ws.addEventListener("message", (event) => {
        if (ws === this.socket) {
          void this.handleMessage(event.data, ws);
        }
      });

      ws.addEventListener("error", () => {
        // close listener handles reconnect or terminal error
      });

      ws.addEventListener("close", (event) => {
        if (ws !== this.socket) return;
        this.stopHeartbeat();
        this.clearWaitingTimer();
        const closeCode = typeof (event as CloseEvent | undefined)?.code === "number"
          ? (event as CloseEvent).code
          : 1006;
        const closeReason = typeof (event as CloseEvent | undefined)?.reason === "string"
          ? (event as CloseEvent).reason
          : "";
        if (!this.intentionallyClosed && this.state !== "suspended") {
          if (closeCode === 4401) {
            this.enterTerminalFailure({
              reason: "auth-required",
              message: "远控中转鉴权失败（HTTP 401），请确认本机已登录 ZCode 账号",
            });
            return;
          }
          if (closeCode === 4403) {
            this.enterTerminalFailure({
              reason: "relay-unavailable",
              message: closeReason
                ? `远控中转拒绝连接（${closeReason}）`
                : "远控中转拒绝连接（HTTP 403）",
            });
            return;
          }
          this.scheduleReconnect();
        }
      });
    } catch (err) {
      if (ac.signal.aborted || gen !== this.socketGeneration || this.intentionallyClosed) return;
      if (err instanceof RemoteRelayError && !err.retryable) {
        this.enterTerminalFailure({ reason: err.reason, message: err.message });
      } else {
        this.scheduleReconnect();
      }
    }
  }

  measurePayloadBytes(payload: object): number {
    return this.prepareDataEnvelope(payload).bytes;
  }

  private prepareDataEnvelope(payload: object): { json: string; bytes: number } {
    const cached = this.payloadJsonCache.get(payload);
    if (cached) return cached;
    const envelope = {
      type: "data",
      payload,
      client_ts: Math.floor(Date.now() / 1000),
    };
    const json = JSON.stringify(envelope);
    const entry = { json, bytes: textEncoder.encode(json).byteLength };
    this.payloadJsonCache.set(payload, entry);
    return entry;
  }

  sendPayload(payload: object): boolean {
    return this.sendPayloadResult(payload).kind === "sent";
  }

  sendPayloadResult(payload: object): { kind: "sent" | "oversize" | "unavailable"; bytes?: number } {
    const prepared = this.prepareDataEnvelope(payload);
    if (prepared.bytes > MAX_PHYSICAL_BYTES) {
      return { kind: "oversize", bytes: prepared.bytes };
    }
    const zt = (payload as { zcode_type?: unknown }).zcode_type;
    const allowRetainedAck = zt === "rpc-frame-ack" && this.canContinueRetainedRpc(true);
    if (this.state !== "paired" && !allowRetainedAck) {
      return { kind: "unavailable" };
    }
    if (this.socket?.readyState !== this.WebSocketCtor.OPEN) {
      return { kind: "unavailable" };
    }
    this.socket.send(prepared.json);
    return { kind: "sent", bytes: prepared.bytes };
  }

  requestAppPayload<T extends Record<string, unknown>>(
    request: Record<string, unknown> & { requestId: string },
    isMatch: (payload: Record<string, unknown>) => payload is T,
    timeoutMs = 12_000,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(request.requestId);
        reject(
          new RemoteRelayError(
            "desktop-bootstrap-timeout",
            true,
            "桌面端响应超时，请确认电脑端 ZCode 正在运行并联网",
          ),
        );
      }, timeoutMs);
      this.pendingRequests.set(request.requestId, {
        isMatch,
        resolve: (val) => resolve(val as T),
        reject: (failure) => reject(new RemoteRelayError(failure.reason, false, failure.message)),
        timer,
      });
      if (!this.sendPayload(request)) {
        clearTimeout(timer);
        this.pendingRequests.delete(request.requestId);
        reject(new RemoteRelayError("relay-unavailable", true, "远控通道尚未就绪"));
      }
    });
  }

  suspend(): void {
    if (
      this.state !== "paired" &&
      this.state !== "connecting" &&
      this.state !== "reconnecting" &&
      this.state !== "authenticating" &&
      this.state !== "waiting"
    ) {
      return;
    }
    if (!this.authenticated) this.closeSocket();
    this.tokenController?.abort();
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = undefined;
    }
    this.clearReconnectTimer();
    this.stopHeartbeat();
    this.clearWaitingTimer();
    this.setState("suspended");
  }

  async recoverConnection(timeoutMs = 15_000): Promise<void> {
    if (this.intentionallyClosed) throw new Error("Remote relay client disposed");
    this.clearReconnectTimer();
    this.stopHeartbeat();
    this.clearWaitingTimer();
    if (
      this.state === "suspended" &&
      this.wasPaired &&
      this.socket?.readyState === this.WebSocketCtor.OPEN
    ) {
      this.setState("reconnecting");
      this.sendPairStatusQuery();
      try {
        await this.waitForPaired(3_000);
        return;
      } catch {
        // fall through to full reconnect
      }
    }
    this.reconnectAttempt = 0;
    this.reconnectNow();
    await this.waitForPaired(timeoutMs);
  }

  dispose(): void {
    this.intentionallyClosed = true;
    this.tokenController?.abort();
    if (this.handshakeTimer) clearTimeout(this.handshakeTimer);
    this.stopHeartbeat();
    this.clearWaitingTimer();
    this.clearDesktopOfflineFailureTimer();
    this.clearReconnectTimer();
    for (const [id, req] of this.pendingRequests) {
      clearTimeout(req.timer);
      this.pendingRequests.delete(id);
      req.reject({ reason: "desktop-disconnected", message: "远程连接已关闭" });
    }
    this.rejectPairedWaiters(new Error("Remote relay transport disposed."));
    this.closeSocket();
    this.setState("idle");
  }

  private canContinueRetainedRpc(requirePairedSocket = true): boolean {
    return (
      (this.state === "suspended" || this.state === "reconnecting") &&
      this.authenticated &&
      (!requirePairedSocket || this.socket === this.pairedSocket) &&
      this.socket?.readyState === this.WebSocketCtor.OPEN
    );
  }

  private async handleMessage(rawData: unknown, fromSocket: WebSocket): Promise<void> {
    if (fromSocket !== this.socket || this.intentionallyClosed) return;
    let text: string;
    if (typeof rawData === "string") {
      if (textEncoder.encode(rawData).byteLength > MAX_PHYSICAL_BYTES) {
        this.options.onRawTransportFault?.("remote.rpcFrame.envelopeTooLarge");
        return;
      }
      text = rawData;
    } else if (rawData instanceof ArrayBuffer || ArrayBuffer.isView(rawData)) {
      if (rawData.byteLength > MAX_PHYSICAL_BYTES) {
        this.options.onRawTransportFault?.("remote.rpcFrame.envelopeTooLarge");
        return;
      }
      text = new TextDecoder().decode(rawData);
    } else if (typeof Blob !== "undefined" && rawData instanceof Blob) {
      if (rawData.size > MAX_PHYSICAL_BYTES) {
        this.options.onRawTransportFault?.("remote.rpcFrame.envelopeTooLarge");
        return;
      }
      text = await rawData.text();
    } else {
      return;
    }

    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(text) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    if (fromSocket !== this.socket || this.intentionallyClosed) return;

    switch (msg.type) {
      case "auth_challenge": {
        if (!this.options.passHash || typeof msg.nonce !== "string") return;
        const proof = await calculateHmacProof(
          this.options.passHash,
          msg.nonce,
          "terminal",
          this.options.deviceSid,
        );
        if (fromSocket !== this.socket || this.intentionallyClosed) return;
        this.sendRaw({
          type: "auth_response",
          device_sid: this.options.deviceSid,
          proof,
          client_ts: Date.now(),
        });
        break;
      }
      case "auth_ack": {
        if (this.state !== "authenticating") return;
        if (typeof msg.device_sid === "string" && msg.device_sid !== this.options.deviceSid) return;
        this.authenticated = true;
        if (this.handshakeTimer) {
          clearTimeout(this.handshakeTimer);
          this.handshakeTimer = undefined;
        }
        this.reconnectAttempt = 0;
        if (typeof msg.pair_status === "string") {
          this.applyPairStatus(msg.pair_status);
        }
        break;
      }
      case "pair_status_ack": {
        if (!this.authenticated) return;
        if (this.state === "suspended") {
          if (msg.pair_status === "waiting" || msg.pair_status === "waiting_terminal") {
            this.pairedSocket = undefined;
          }
          return;
        }
        if (typeof msg.pair_status === "string") {
          this.applyPairStatus(msg.pair_status);
        }
        break;
      }
      case "data": {
        if (!this.authenticated) return;
        const payload = msg.payload;
        if (this.state === "paired") {
          this.handleDataPayload(payload);
        } else if (this.canContinueRetainedRpc(true) && isRpcTransportPayload(payload)) {
          this.options.onRawTransportPayload?.(payload);
        }
        break;
      }
      case "error": {
        const code = typeof msg.code === "string" ? msg.code : "INTERNAL";
        const message = typeof msg.message === "string" ? msg.message : undefined;
        this.handleRelayError(code, message);
        break;
      }
    }
  }

  private applyPairStatus(pairStatus: string): void {
    this.pairedSocket = pairStatus === "matched" ? this.socket : undefined;
    if (pairStatus === "waiting" || pairStatus === "waiting_terminal") {
      if (this.wasPaired) {
        this.clearReconnectTimer();
        this.clearWaitingTimer();
        this.clearDesktopOfflineFailureTimer();
        this.setState("waiting");
        this.startHeartbeat();
        return;
      }
      this.setState("waiting");
      this.startHeartbeat();
      this.startWaitingTimer();
      return;
    }

    if (pairStatus === "matched") {
      const prevGen = this.lastPairedSocketGeneration;
      const readyKind =
        prevGen === 0 ? null : prevGen === this.socketGeneration ? "same-socket" : "reconnected-socket";
      this.reconnectAttempt = 0;
      this.clearDesktopOfflineFailureTimer();
      this.clearReconnectTimer();
      this.clearWaitingTimer();
      this.setState("paired");
      this.wasPaired = true;
      this.hadPairedSession = true;
      this.lastPairedSocketGeneration = this.socketGeneration;
      this.startHeartbeat();
      if (readyKind) {
        this.options.onSendReady?.({ kind: readyKind });
      }
    }
  }

  private handleRelayError(code: string, message?: string): void {
    if (code === "KICKED") {
      const now = Date.now();
      if (this.lastKickAt !== undefined && now - this.lastKickAt < 60_000) {
        this.enterTerminalFailure({ reason: "session-conflict", message });
        return;
      }
      this.lastKickAt = now;
      this.scheduleReconnect(2_500);
      return;
    }
    if (code === "DEVICE_OFFLINE") {
      this.stopHeartbeat();
      this.clearWaitingTimer();
      this.wasPaired = false;
      this.desktopOfflineFailureTimer ??= setTimeout(() => {
        this.desktopOfflineFailureTimer = undefined;
        this.enterTerminalFailure({
          reason: "desktop-disconnected",
          message: message || "桌面端已离线",
        });
      }, this.options.desktopOfflineGraceMs ?? 15_000);
      this.closeSocket();
      this.scheduleReconnect(1_000);
      return;
    }
    if (code === "AUTH_FAILED") {
      this.enterTerminalFailure({
        reason: "device-not-owned",
        message: message || "该设备不属于当前登录账号",
      });
      return;
    }
    if (code === "WRONG_PARAM") {
      this.enterTerminalFailure({
        reason: "invalid-mobile-connection",
        message: message?.trim() ? `WRONG_PARAM: ${message.trim()}` : "WRONG_PARAM",
      });
      return;
    }
    if (code === "INTERNAL") {
      if (this.wasPaired && this.canContinueRetainedRpc(false)) {
        this.pairedSocket = undefined;
        return;
      }
      this.stopHeartbeat();
      this.clearWaitingTimer();
      this.wasPaired = false;
      this.closeSocket();
      this.scheduleReconnect();
      return;
    }
    this.enterTerminalFailure({ reason: "relay-unavailable", message: message || code });
  }

  private handleDataPayload(payload: unknown): void {
    if (isRpcTransportPayload(payload) && this.options.onRawTransportPayload?.(payload)) {
      return;
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
    const rec = payload as Record<string, unknown>;
    const zt = rec.zcode_type;
    if ((zt === "app-error" || zt === "workspace-bridge-error") && typeof rec.requestId === "string") {
      const pending = this.pendingRequests.get(rec.requestId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingRequests.delete(rec.requestId);
        const reason =
          typeof rec.reason === "string"
            ? (rec.reason as RemoteRelayFailureReason)
            : "unexpected-error";
        const error = typeof rec.error === "string" ? rec.error : undefined;
        pending.reject({ reason, message: error });
        return;
      }
    }
    for (const [id, pending] of this.pendingRequests) {
      if (pending.isMatch(rec)) {
        clearTimeout(pending.timer);
        this.pendingRequests.delete(id);
        pending.resolve(rec);
        return;
      }
    }
    this.options.onAppPayload?.(rec);
  }

  private startHeartbeat(): void {
    this.armHeartbeatWatchdog();
    if (this.heartbeatTimer) return;
    const interval = this.options.heartbeatIntervalMs ?? 10_000;
    const tick = () => {
      this.heartbeatTimer = setTimeout(() => {
        this.heartbeatTimer = undefined;
        if (this.state !== "paired" && this.state !== "waiting") return;
        this.sendPairStatusQuery();
        tick();
      }, interval);
    };
    tick();
  }

  private armHeartbeatWatchdog(): void {
    if (this.state !== "paired" && this.state !== "waiting") return;
    if (this.heartbeatAckWatchdogTimer) clearTimeout(this.heartbeatAckWatchdogTimer);
    this.heartbeatAckWatchdogTimer = setTimeout(() => {
      this.heartbeatAckWatchdogTimer = undefined;
      if (this.state !== "paired" && this.state !== "waiting") return;
      this.reconnectNow();
    }, this.options.heartbeatAckTimeoutMs ?? 30_000);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    if (this.heartbeatAckWatchdogTimer) {
      clearTimeout(this.heartbeatAckWatchdogTimer);
      this.heartbeatAckWatchdogTimer = undefined;
    }
  }

  private sendPairStatusQuery(): boolean {
    return this.sendRaw({
      type: "pair_status_query",
      ...(this.options.passHash ? { device_sid: this.options.deviceSid } : {}),
      client_ts: Math.floor(Date.now() / 1000),
    });
  }

  private startWaitingTimer(): void {
    this.clearWaitingTimer();
    this.waitingTimer = setTimeout(() => {
      if (this.state === "waiting") {
        this.enterTerminalFailure({
          reason: "desktop-disconnected",
          message: "等待桌面端配对超时",
        });
      }
    }, this.options.waitingTimeoutMs ?? 30_000);
  }

  private clearWaitingTimer(): void {
    if (this.waitingTimer) {
      clearTimeout(this.waitingTimer);
      this.waitingTimer = undefined;
    }
  }

  private clearDesktopOfflineFailureTimer(): void {
    if (this.desktopOfflineFailureTimer) {
      clearTimeout(this.desktopOfflineFailureTimer);
      this.desktopOfflineFailureTimer = undefined;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private reconnectNow(): void {
    this.closeSocket();
    this.setState("reconnecting");
    void this.connect();
  }

  private scheduleReconnect(explicitDelayMs?: number): void {
    if (this.intentionallyClosed || this.state === "suspended" || this.reconnectTimer) return;
    const delay = explicitDelayMs ?? Math.min(10_000, 500 * 2 ** Math.min(this.reconnectAttempt++, 8));
    this.closeSocket();
    this.setState("reconnecting");
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.intentionallyClosed || this.state === "suspended") return;
      this.wasPaired = false;
      this.closeSocket();
      void this.connect();
    }, delay);
  }

  private closeSocket(): void {
    const s = this.socket;
    this.socket = undefined;
    this.pairedSocket = undefined;
    this.authenticated = false;
    try {
      s?.close();
    } catch {
      // ignore
    }
  }

  private sendRaw(msg: object): boolean {
    if (this.socket?.readyState !== this.WebSocketCtor.OPEN) return false;
    const raw = JSON.stringify(msg);
    if (textEncoder.encode(raw).byteLength > MAX_PHYSICAL_BYTES) return false;
    this.socket.send(raw);
    return true;
  }

  private waitForPaired(timeoutMs = 15_000): Promise<void> {
    if (this.state === "paired") return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          this.pairedWaiters.delete(waiter);
          reject(new Error("Web remote control relay did not recover before timeout."));
        }, timeoutMs),
      };
      this.pairedWaiters.add(waiter);
    });
  }

  private resolvePairedWaiters(): void {
    for (const w of this.pairedWaiters) {
      clearTimeout(w.timer);
      w.resolve();
    }
    this.pairedWaiters.clear();
  }

  private rejectPairedWaiters(err: Error): void {
    for (const w of this.pairedWaiters) {
      clearTimeout(w.timer);
      w.reject(err);
    }
    this.pairedWaiters.clear();
  }

  private enterTerminalFailure(failure: RemoteRelayFailure): void {
    this.intentionallyClosed = true;
    this.stopHeartbeat();
    this.clearWaitingTimer();
    this.clearDesktopOfflineFailureTimer();
    this.clearReconnectTimer();
    this.setState(failure.reason === "session-conflict" ? "kicked" : "error");
    this.rejectPairedWaiters(new Error(failure.message ?? failure.reason));
    for (const [id, req] of this.pendingRequests) {
      clearTimeout(req.timer);
      this.pendingRequests.delete(id);
      req.reject(failure);
    }
    this.options.onFailure?.(failure);
    this.closeSocket();
  }

  private setState(next: RemoteRelayTransportState): void {
    if (this.state === next) return;
    this.state = next;
    this.options.onStateChange?.(next);
    if (next === "paired") {
      this.resolvePairedWaiters();
    } else if (next === "error" || next === "kicked") {
      this.rejectPairedWaiters(new Error(`Remote relay entered ${next}`));
    }
  }
}
