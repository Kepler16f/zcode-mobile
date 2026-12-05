import {
  BIGMODEL_PROVIDER_ID,
  ZAI_CN_PROVIDER_ID,
  ZAI_PROVIDER_ID,
  type Locale,
} from "@zcode/shared";
import { readSafeLocalStorage, writeSafeLocalStorage } from "@/lib/browserEnvironment.js";
import { callBridgeJson, getRemoteControlBridge } from "@/settings/mobileAppBridge.js";

export const DEFAULT_REMOTE_CONTROL_URL = "https://zcode.z.ai/remote";
const TRUSTED_REMOTE_HOSTS = new Set(["zcode.z.ai"]);
const RECENT_DEVICES_STORAGE_KEY = "zcode-mobile.remote-devices.v1";
const RECENT_URL_CREDENTIAL_PREFIX = "mobile:remote-control:url:";
const MAX_RECENT_DEVICES = 8;
const QR_SCAN_TIMEOUT_MS = 5 * 60_000;

export interface RemoteControlCredentialStore {
  load(key: string): Promise<string | null>;
  save?(key: string, value: string): Promise<void>;
  delete?(key: string): Promise<void>;
}

export interface ParsedRemoteControlDevice {
  key: string;
  url: string;
  redactedUrl: string;
  name: string;
  mid: string | null;
  appVersion: string | null;
  hasSessionId: boolean;
}

export interface RecentRemoteControlDevice {
  key: string;
  name: string;
  mid: string | null;
  appVersion: string | null;
  lastConnectedAt: number;
}

export interface RemoteQrScanResult {
  ok: boolean;
  url?: string;
  cancelled?: boolean;
  error?: string;
}

/**
 * 校验官方远控 URL 白名单（与 Android 端 RemoteControlUrlPolicy 严格同口径）。
 * 仅允许 https://zcode.z.ai 下的 /remote、/remote/...、/cn/remote、/cn/remote/... 路径。
 */
export function isTrustedRemoteControlUrl(rawUrl: string | null | undefined): boolean {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return false;
    if (!TRUSTED_REMOTE_HOSTS.has(parsed.hostname.toLowerCase())) return false;
    if (parsed.port && parsed.port !== "443") return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.pathname.includes("..")) return false;
    return (
      parsed.pathname === "/remote" ||
      parsed.pathname.startsWith("/remote/") ||
      parsed.pathname === "/cn/remote" ||
      parsed.pathname.startsWith("/cn/remote/")
    );
  } catch {
    return false;
  }
}

/** 脱敏远控 URL：遮蔽 sid/token/code 等会话凭证参数，安全用于日志与界面辅助展示。 */
export function redactRemoteControlUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl.trim());
    for (const key of Array.from(parsed.searchParams.keys())) {
      const lower = key.toLowerCase();
      if (lower === "sid" || lower === "token" || lower === "code") {
        parsed.searchParams.set(key, "***");
      }
    }
    return parsed.toString();
  } catch {
    return "<invalid-url>";
  }
}

/** 解析桌面远控 URL 中的主机名、设备 ID 与版本号。 */
export function parseRemoteControlDevice(rawUrl: string): ParsedRemoteControlDevice | null {
  const trimmed = rawUrl.trim();
  if (!isTrustedRemoteControlUrl(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    const nameParam = parsed.searchParams.get("name")?.trim() || "";
    const mid = parsed.searchParams.get("mid")?.trim() || null;
    const appVersion = parsed.searchParams.get("app_version")?.trim() || null;
    const hasSessionId = Boolean(parsed.searchParams.get("sid")?.trim());
    const name = nameParam
      ? nameParam.slice(0, 48)
      : mid
        ? `Desktop ${mid.slice(0, 8)}`
        : "ZCode Desktop";
    const key = mid ? `mid:${mid}` : `path:${parsed.pathname}`;
    return {
      key,
      url: parsed.toString(),
      redactedUrl: redactRemoteControlUrl(trimmed),
      name,
      mid,
      appVersion,
      hasSessionId,
    };
  } catch {
    return null;
  }
}

function synthesizeFallbackUserInfo(jwt?: string | null): string | null {
  const token = jwt?.trim();
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const padded = parts[1].replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(parts[1].length / 4) * 4, "=");
    const binary = globalThis.atob ? globalThis.atob(padded) : "";
    if (!binary) return null;
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    const jsonText = new TextDecoder().decode(bytes);
    const payload = JSON.parse(jsonText) as Record<string, unknown>;
    const id =
      (typeof payload.sub === "string" && payload.sub.trim()) ||
      (typeof payload.user_id === "string" && payload.user_id.trim()) ||
      (typeof payload.id === "string" && payload.id.trim()) ||
      "zcode-user";
    const username =
      (typeof payload.username === "string" && payload.username.trim()) ||
      (typeof payload.name === "string" && payload.name.trim()) ||
      (typeof payload.email === "string" && payload.email.trim()) ||
      id;
    return JSON.stringify({ id, username });
  } catch {
    return null;
  }
}

/**
 * 组装仅注入到官方 https://zcode.z.ai 远控页的免登与主题脚本。
 * 凭据键与官网 Coding Plan / ZCode Web 同源（含 user_info 与规范化 active_provider），保证已登录用户直接复用登录态。
 */
export function buildRemoteControlAuthInjectionScript(params: {
  credentials: {
    zcodeJwtToken?: string | null;
    zaiAccessToken?: string | null;
    bigmodelAccessToken?: string | null;
    zaiCnAccessToken?: string | null;
    zaiUserInfo?: string | null;
    bigmodelUserInfo?: string | null;
    zaiCnUserInfo?: string | null;
    activeProvider?: string | null;
  };
  dark: boolean;
  locale: Locale;
}): string {
  const zcodeJwt = params.credentials.zcodeJwtToken?.trim() || null;
  const zaiToken = params.credentials.zaiAccessToken?.trim() || null;
  const bigmodelToken =
    params.credentials.bigmodelAccessToken?.trim() ||
    params.credentials.zaiCnAccessToken?.trim() ||
    null;
  const rawActiveProvider = params.credentials.activeProvider?.trim() || null;
  const normalizedActiveProvider =
    rawActiveProvider === ZAI_CN_PROVIDER_ID
      ? BIGMODEL_PROVIDER_ID
      : rawActiveProvider || (zaiToken ? ZAI_PROVIDER_ID : bigmodelToken ? BIGMODEL_PROVIDER_ID : null);
  const fallbackUserInfo = zcodeJwt ? synthesizeFallbackUserInfo(zcodeJwt) : null;
  const zaiUserInfo =
    params.credentials.zaiUserInfo?.trim() ||
    (normalizedActiveProvider === ZAI_PROVIDER_ID ? fallbackUserInfo : null);
  const bigmodelUserInfo =
    params.credentials.bigmodelUserInfo?.trim() ||
    params.credentials.zaiCnUserInfo?.trim() ||
    (normalizedActiveProvider === BIGMODEL_PROVIDER_ID ? fallbackUserInfo : null);

  const updates: Record<string, string | null> = {
    zcodejwttoken: zcodeJwt,
    [`oauth:${ZAI_PROVIDER_ID}:access_token`]: zaiToken,
    [`oauth:${ZAI_PROVIDER_ID}:user_info`]: zaiUserInfo,
    [`oauth:${BIGMODEL_PROVIDER_ID}:access_token`]: bigmodelToken,
    [`oauth:${BIGMODEL_PROVIDER_ID}:user_info`]: bigmodelUserInfo,
    "oauth:active_provider": normalizedActiveProvider,
  };
  const storageLines = Object.entries(updates)
    .filter(([, value]) => Boolean(value))
    .map(([key, value]) => `localStorage.setItem(${JSON.stringify(key)}, ${JSON.stringify(value)});`)
    .join("\n  ");
  const theme = params.dark ? "zai-dark" : "zai-light";
  const resolvedLocale = params.locale === "zh-CN" ? "zh-CN" : "en-US";
  return `(() => {
  try {
  ${storageLines}
  localStorage.setItem("zcode-theme", ${JSON.stringify(theme)});
  window.__zcodeLang__ = ${JSON.stringify(resolvedLocale)};
  } catch (_) {}
})()`;
}

export function readRecentRemoteDevices(): RecentRemoteControlDevice[] {
  const raw = readSafeLocalStorage(RECENT_DEVICES_STORAGE_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is RecentRemoteControlDevice =>
          Boolean(item) &&
          typeof item === "object" &&
          typeof (item as RecentRemoteControlDevice).key === "string" &&
          typeof (item as RecentRemoteControlDevice).name === "string" &&
          typeof (item as RecentRemoteControlDevice).lastConnectedAt === "number",
      )
      .sort((a, b) => b.lastConnectedAt - a.lastConnectedAt)
      .slice(0, MAX_RECENT_DEVICES);
  } catch {
    return [];
  }
}

function writeRecentRemoteDevices(devices: RecentRemoteControlDevice[]): void {
  writeSafeLocalStorage(
    RECENT_DEVICES_STORAGE_KEY,
    JSON.stringify(devices.slice(0, MAX_RECENT_DEVICES)),
  );
}

/** 将远控设备展示信息写入普通存储，并将含 sid 的完整 URL 加密存入 Android Keystore。 */
export async function rememberRemoteDevice(
  credentialService: RemoteControlCredentialStore | null | undefined,
  rawUrl: string,
): Promise<RecentRemoteControlDevice | null> {
  const parsed = parseRemoteControlDevice(rawUrl);
  if (!parsed || (!parsed.mid && !parsed.hasSessionId)) return null;
  if (credentialService?.save) {
    try {
      await credentialService.save(`${RECENT_URL_CREDENTIAL_PREFIX}${parsed.key}`, parsed.url);
    } catch {
      // Keystore 写入失败时不阻断远控打开，只是不保存快捷记录
      return null;
    }
  }
  const nextItem: RecentRemoteControlDevice = {
    key: parsed.key,
    name: parsed.name,
    mid: parsed.mid,
    appVersion: parsed.appVersion,
    lastConnectedAt: Date.now(),
  };
  const merged = [
    nextItem,
    ...readRecentRemoteDevices().filter((item) => item.key !== parsed.key),
  ].slice(0, MAX_RECENT_DEVICES);
  writeRecentRemoteDevices(merged);
  return nextItem;
}

export async function loadRememberedRemoteUrl(
  credentialService: RemoteControlCredentialStore | null | undefined,
  key: string,
): Promise<string | null> {
  if (!credentialService?.load) return null;
  try {
    const saved = await credentialService.load(`${RECENT_URL_CREDENTIAL_PREFIX}${key}`);
    return saved && isTrustedRemoteControlUrl(saved) ? saved : null;
  } catch {
    return null;
  }
}

export async function removeRememberedRemoteDevice(
  credentialService: RemoteControlCredentialStore | null | undefined,
  key: string,
): Promise<RecentRemoteControlDevice[]> {
  const next = readRecentRemoteDevices().filter((item) => item.key !== key);
  writeRecentRemoteDevices(next);
  if (credentialService?.delete) {
    try {
      await credentialService.delete(`${RECENT_URL_CREDENTIAL_PREFIX}${key}`);
    } catch {
      // 忽略 Keystore 键已不存在的情况
    }
  }
  return next;
}

export async function clearRemoteControlState(
  credentialService: RemoteControlCredentialStore | null | undefined,
): Promise<{ ok: boolean; error?: string }> {
  const devices = readRecentRemoteDevices();
  writeRecentRemoteDevices([]);
  if (credentialService?.delete) {
    await Promise.all(
      devices.map((item) =>
        credentialService.delete?.(`${RECENT_URL_CREDENTIAL_PREFIX}${item.key}`).catch(() => {}),
      ),
    );
  }
  const bridge = getRemoteControlBridge();
  if (!bridge?.clearSessionData) {
    return { ok: true };
  }
  const reply = callBridgeJson<{ ok?: boolean; error?: string }>(() => bridge.clearSessionData?.());
  return { ok: reply?.ok === true, error: reply?.error };
}

export async function openRemoteControlSession(params: {
  url: string;
  credentialService?: RemoteControlCredentialStore | null;
  dark: boolean;
  locale: Locale;
  title?: string;
}): Promise<{ ok: boolean; error?: string; device?: ParsedRemoteControlDevice | null }> {
  const trimmed = params.url.trim();
  if (!isTrustedRemoteControlUrl(trimmed)) {
    return { ok: false, error: "仅支持打开官方远控地址（https://zcode.z.ai/remote/...）" };
  }
  const bridge = getRemoteControlBridge();
  if (!bridge?.open) {
    return { ok: false, error: "当前宿主未提供远程控制原生容器" };
  }

  let script: string | undefined;
  if (params.credentialService?.load) {
    const loadCred = (key: string) => params.credentialService!.load(key).catch(() => null);
    const [
      zcodeJwtToken,
      zaiAccessToken,
      bigmodelAccessToken,
      zaiCnAccessToken,
      zaiUserInfo,
      bigmodelUserInfo,
      zaiCnUserInfo,
      activeProvider,
    ] = await Promise.all([
      loadCred("zcodejwttoken"),
      loadCred(`oauth:${ZAI_PROVIDER_ID}:access_token`),
      loadCred(`oauth:${BIGMODEL_PROVIDER_ID}:access_token`),
      loadCred(`oauth:${ZAI_CN_PROVIDER_ID}:access_token`),
      loadCred(`oauth:${ZAI_PROVIDER_ID}:user_info`),
      loadCred(`oauth:${BIGMODEL_PROVIDER_ID}:user_info`),
      loadCred(`oauth:${ZAI_CN_PROVIDER_ID}:user_info`),
      loadCred("oauth:active_provider"),
    ]);
    script = buildRemoteControlAuthInjectionScript({
      credentials: { zcodeJwtToken, zaiAccessToken, bigmodelAccessToken, zaiCnAccessToken, zaiUserInfo, bigmodelUserInfo, zaiCnUserInfo, activeProvider },
      dark: params.dark,
      locale: params.locale,
    });
  }

  const parsed = parseRemoteControlDevice(trimmed);
  const title = params.title?.trim() || parsed?.name || "ZCode Desktop";
  const reply = callBridgeJson<{ ok?: boolean; error?: string }>(() =>
    bridge.open?.(JSON.stringify({ url: trimmed, ...(script ? { script } : {}), title, dark: params.dark })),
  );
  if (!reply?.ok) {
    return { ok: false, error: reply?.error ?? "打开远控容器失败" };
  }
  await rememberRemoteDevice(params.credentialService, trimmed);
  return { ok: true, device: parsed };
}

let activeQrScanPromise: Promise<RemoteQrScanResult> | null = null;
let qrScanSerial = 0;

/** 调起原生轻量二维码扫描页，通过 window.__zcodeRemoteQrScanned 接收扫描结果。 */
export function scanRemoteControlQr(): Promise<RemoteQrScanResult> {
  if (activeQrScanPromise) return activeQrScanPromise;
  const bridge = getRemoteControlBridge();
  if (!bridge?.scanQr) {
    return Promise.resolve({ ok: false, error: "当前宿主不支持内置二维码扫描" });
  }
  const requestId = `remote-qr-${Date.now()}-${++qrScanSerial}`;
  activeQrScanPromise = new Promise<RemoteQrScanResult>((resolve) => {
    let settled = false;
    const host = globalThis as { __zcodeRemoteQrScanned?: (raw: string) => void };
    const finish = (result: RemoteQrScanResult) => {
      if (settled) return;
      settled = true;
      if (host.__zcodeRemoteQrScanned === onScanned) {
        delete host.__zcodeRemoteQrScanned;
      }
      globalThis.clearTimeout(timer);
      resolve(result);
    };
    const onScanned = (raw: string) => {
      try {
        const payload = JSON.parse(String(raw)) as {
          requestId?: string;
          ok?: boolean;
          url?: string;
          cancelled?: boolean;
          error?: string;
        };
        if (payload.requestId && payload.requestId !== requestId) return;
        finish({
          ok: payload.ok === true && Boolean(payload.url),
          ...(payload.url ? { url: payload.url } : {}),
          ...(payload.cancelled ? { cancelled: true } : {}),
          ...(payload.error ? { error: payload.error } : {}),
        });
      } catch {
        finish({ ok: false, error: "扫码结果解析失败" });
      }
    };
    const timer = globalThis.setTimeout(() => {
      bridge.cancelScanQr?.(requestId);
      finish({ ok: false, cancelled: true });
    }, QR_SCAN_TIMEOUT_MS);

    host.__zcodeRemoteQrScanned = onScanned;
    const started = callBridgeJson<{ started?: boolean; error?: string }>(() =>
      bridge.scanQr?.(requestId),
    );
    if (!started?.started) {
      finish({ ok: false, error: started?.error ?? "无法拉起二维码扫描页" });
    }
  }).finally(() => {
    activeQrScanPromise = null;
  });
  return activeQrScanPromise;
}
