/**
 * Android 原生远控 WebSocket 适配器。
 *
 * 根因：主 WebView 托管在 https://appassets.androidplatform.net，内置 WebSocket 必然携带
 * `Origin: https://appassets.androidplatform.net`，官方中转网关 `wss://zcode.z.ai/ws`
 * 会直接返回 HTTP 403。本模块把标准 WebSocket 接口桥接到原生 `zcodeRemoteControl.wsConnect/wsSend/wsClose`
 * （原生侧携带 `Origin: https://zcode.z.ai` 建立 TLS 101 升级），并在无原生桥时返回 null 回退浏览器 WebSocket。
 */
import { getRemoteControlBridge, parseBridgeJson } from "@/settings/mobileAppBridge.js";

type WsEventPayload = {
  id?: string;
  type?: "open" | "message" | "error" | "close";
  data?: string;
  message?: string;
  code?: number;
  reason?: string;
};

type ListenerFn = (event: unknown) => void;

const activeSockets = new Map<string, NativeRelayWebSocketInstance>();
let nextSocketSeq = 0;

function ensureNativeWsCallbackInstalled(): void {
  const host = globalThis as { __zcodeRemoteWsEvent?: (raw: string) => void };
  if (typeof host.__zcodeRemoteWsEvent === "function") return;
  host.__zcodeRemoteWsEvent = (raw: string) => {
    const evt = parseBridgeJson<WsEventPayload>(raw);
    if (!evt?.id || !evt.type) return;
    const target = activeSockets.get(evt.id);
    if (!target) return;
    target.handleNativeEvent(evt);
  };
}

class NativeRelayWebSocketInstance {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;

  readonly url: string;
  readyState: number = 0;
  private readonly socketId: string;
  private readonly listeners = new Map<string, Set<ListenerFn>>();

  constructor(url: string) {
    this.url = url;
    this.socketId = `rws-${Date.now().toString(36)}-${++nextSocketSeq}`;
    ensureNativeWsCallbackInstalled();
    activeSockets.set(this.socketId, this);
    const bridge = getRemoteControlBridge();
    if (!bridge?.wsConnect) {
      this.scheduleFailure(1006, "当前宿主未提供原生远控 WebSocket 通道");
      return;
    }
    const res = parseBridgeJson<{ ok?: boolean; error?: string }>(
      bridge.wsConnect(this.socketId, url),
    );
    if (!res?.ok) {
      this.scheduleFailure(1006, res?.error ?? "无法建立原生远控 WebSocket 连接");
    }
  }

  private scheduleFailure(code: number, reason: string): void {
    queueMicrotask(() => {
      this.handleNativeEvent({ id: this.socketId, type: "error", message: reason });
      this.handleNativeEvent({ id: this.socketId, type: "close", code, reason });
    });
  }

  addEventListener(type: string, listener: ListenerFn): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: ListenerFn): void {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: string): void {
    if (this.readyState !== 1) return;
    const bridge = getRemoteControlBridge();
    const res = parseBridgeJson<{ ok?: boolean; error?: string }>(
      bridge?.wsSend?.(this.socketId, String(data)),
    );
    if (!res?.ok) {
      this.handleNativeEvent({
        id: this.socketId,
        type: "error",
        message: res?.error ?? "WebSocket 发送失败",
      });
    }
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState === 2 || this.readyState === 3) return;
    this.readyState = 2;
    const bridge = getRemoteControlBridge();
    try {
      bridge?.wsClose?.(this.socketId, code, reason);
    } catch {
      // ignore close bridge failure
    }
    activeSockets.delete(this.socketId);
    this.readyState = 3;
  }

  handleNativeEvent(evt: WsEventPayload): void {
    if (evt.type === "open") {
      if (this.readyState !== 0) return;
      this.readyState = 1;
      this.dispatch("open", { type: "open" });
      return;
    }
    if (evt.type === "message") {
      if (this.readyState !== 1) return;
      this.dispatch("message", { type: "message", data: evt.data ?? "" });
      return;
    }
    if (evt.type === "error") {
      this.dispatch("error", { type: "error", message: evt.message ?? "WebSocket error" });
      return;
    }
    if (evt.type === "close") {
      if (this.readyState === 3) return;
      this.readyState = 3;
      activeSockets.delete(this.socketId);
      this.dispatch("close", {
        type: "close",
        code: typeof evt.code === "number" ? evt.code : 1006,
        reason: evt.reason ?? "",
        wasClean: evt.code === 1000,
      });
    }
  }

  private dispatch(type: string, event: unknown): void {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn(event);
      } catch {
        // isolate listener error
      }
    }
  }
}

export function createAndroidRelayWebSocketCtor(): typeof WebSocket | null {
  const bridge = getRemoteControlBridge();
  if (
    typeof bridge?.wsConnect !== "function" ||
    typeof bridge?.wsSend !== "function" ||
    typeof bridge?.wsClose !== "function"
  ) {
    return null;
  }
  return NativeRelayWebSocketInstance as unknown as typeof WebSocket;
}
