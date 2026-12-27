import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const esbuild = createRequire(path.join(root, "zcode/apps/zcode-cli/package.json"))("esbuild");

const commonBuildOptions = {
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  mainFields: ["module", "main"],
  alias: {
    "@": path.join(root, "zcode/packages/ui/src"),
  },
  nodePaths: [
    path.join(root, "mobile-runtime/node_modules"),
    path.join(root, "zcode/packages/ui/node_modules"),
    path.join(root, "zcode/packages/shared/node_modules"),
    path.join(root, "zcode/packages/rpc/node_modules"),
    path.join(root, "zcode/packages/client/node_modules"),
    path.join(root, "zcode/packages/services/node_modules"),
    path.join(root, "zcode/node_modules"),
  ],
};

async function importTsModule(relPath) {
  const built = await esbuild.build({
    ...commonBuildOptions,
    entryPoints: [path.join(root, relPath)],
  });
  const modUrl = `data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text, "utf8").toString("base64")}`;
  return await import(modUrl);
}

// 1. 构造内存 localStorage + Keystore 替身
const storage = new Map();
globalThis.localStorage = {
  getItem: (k) => (storage.has(k) ? storage.get(k) : null),
  setItem: (k, v) => {
    storage.set(String(k), String(v));
  },
  removeItem: (k) => {
    storage.delete(k);
  },
  clear: () => storage.clear(),
  key: (i) => [...storage.keys()][i] ?? null,
  get length() {
    return storage.size;
  },
};

function makeFakeJwt(payloadObj) {
  const b64url = (obj) =>
    Buffer.from(JSON.stringify(obj), "utf8")
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
  return `${b64url({ alg: "HS256", typ: "JWT" })}.${b64url(payloadObj)}.sig`;
}

const sampleJwt = makeFakeJwt({ sub: "user-888", username: "Tester" });
const keystore = new Map([
  ["zcodejwttoken", sampleJwt],
  ["oauth:zai:access_token", "zai-token-456"],
  ["oauth:active_provider", "zai_cn"],
]);
const credentialService = {
  load: async (key) => keystore.get(key) ?? null,
  save: async (key, value) => {
    keystore.set(key, value);
  },
  delete: async (key) => {
    keystore.delete(key);
  },
};

const mod = await importTsModule("zcode/packages/ui/src/settings/mobileRemoteControlFlow.ts");

// 2. URL 白名单与真实 4.0.0 远控链接解析
const realV4Url =
  "https://zcode.z.ai/remote/v4?sid=d_mock_session_1234567890&mid=00000000-0000-4000-8000-000000000001&name=Mock-Desktop-PC&app_version=4.0.0";

assert.equal(mod.isTrustedRemoteControlUrl(realV4Url), true);
assert.equal(mod.isTrustedRemoteControlUrl("https://zcode.z.ai/remote"), true);
assert.equal(mod.isTrustedRemoteControlUrl("https://zcode.z.ai/remote/v3?sid=abc"), true);
assert.equal(mod.isTrustedRemoteControlUrl("https://zcode.z.ai/cn/remote/v4?sid=abc"), true);

for (const bad of [
  "",
  "http://zcode.z.ai/remote/v4?sid=abc",
  "https://evil.example/remote/v4?sid=abc",
  "https://zcode.z.ai.evil.example/remote/v4?sid=abc",
  "https://user:pass@zcode.z.ai/remote/v4",
  "https://zcode.z.ai:8443/remote/v4",
  "https://zcode.z.ai/coding-plan",
  "https://zcode.z.ai/remote/../coding-plan",
  "javascript:alert(1)",
]) {
  assert.equal(mod.isTrustedRemoteControlUrl(bad), false, `应拒绝非法 URL: ${bad}`);
}

const parsed = mod.parseRemoteControlDevice(realV4Url);
assert.ok(parsed);
assert.equal(parsed.name, "Mock-Desktop-PC");
assert.equal(parsed.mid, "00000000-0000-4000-8000-000000000001");
assert.equal(parsed.appVersion, "4.0.0");
assert.equal(parsed.hasSessionId, true);
assert.ok(!parsed.redactedUrl.includes("d_mock_session_1234567890"), "脱敏 URL 不得泄露 sid");
assert.ok(parsed.redactedUrl.includes("sid=%2A%2A%2A") || parsed.redactedUrl.includes("sid=***"));

// 3. 无桥降级：明确报错而非抛出未捕获异常
const noBridgeRes = await mod.openRemoteControlSession({
  url: realV4Url,
  credentialService,
  dark: true,
  locale: "zh-CN",
});
assert.equal(noBridgeRes.ok, false);
assert.match(noBridgeRes.error, /原生容器/);

// 4. WebView 兜底注入脚本验证：zai_cn 归一化为 bigmodel，且合成 oauth:<provider>:user_info
const fallbackScript = mod.buildRemoteControlAuthInjectionScript({
  credentials: {
    zcodeJwtToken: sampleJwt,
    zaiCnAccessToken: "cn-token-1",
    activeProvider: "zai_cn",
  },
  dark: true,
  locale: "zh-CN",
});
assert.ok(fallbackScript.includes('"oauth:active_provider", "bigmodel"'));
assert.ok(fallbackScript.includes('"oauth:bigmodel:access_token", "cn-token-1"'));
assert.ok(fallbackScript.includes('"oauth:bigmodel:user_info"'));
assert.ok(fallbackScript.includes("Tester"));

// 5. 安装假桥验证打开、凭据注入、Keystore 加密存储与 sid 隔离
const openedRequests = [];
let clearedSessionCalls = 0;
let cancelledScanIds = [];
globalThis.zcodeRemoteControl = {
  open(req) {
    openedRequests.push(JSON.parse(req));
    return JSON.stringify({ ok: true });
  },
  scanQr(requestId) {
    setTimeout(() => {
      globalThis.__zcodeRemoteQrScanned?.(
        JSON.stringify({ requestId, ok: true, url: realV4Url }),
      );
    }, 10);
    return JSON.stringify({ started: true });
  },
  cancelScanQr(requestId) {
    cancelledScanIds.push(requestId);
  },
  close() {
    return JSON.stringify({ ok: true });
  },
  isOpen() {
    return true;
  },
  clearSessionData() {
    clearedSessionCalls += 1;
    return JSON.stringify({ ok: true });
  },
};

const badOpen = await mod.openRemoteControlSession({
  url: "https://evil.example/remote/v4",
  credentialService,
  dark: true,
  locale: "zh-CN",
});
assert.equal(badOpen.ok, false);
assert.equal(openedRequests.length, 0);

const goodOpen = await mod.openRemoteControlSession({
  url: realV4Url,
  credentialService,
  dark: true,
  locale: "zh-CN",
});
assert.equal(goodOpen.ok, true);
assert.equal(openedRequests.length, 1);
assert.equal(openedRequests[0].url, realV4Url);
assert.equal(openedRequests[0].title, "Mock-Desktop-PC");
assert.equal(openedRequests[0].dark, true);
assert.ok(openedRequests[0].script.includes(sampleJwt));
assert.ok(openedRequests[0].script.includes("oauth:bigmodel:user_info"));
assert.ok(openedRequests[0].script.includes("zcode-theme"));

const rawLocal = storage.get("zcode-mobile.remote-devices.v1") ?? "";
assert.ok(rawLocal.includes("Mock-Desktop-PC"));
assert.ok(!rawLocal.includes("d_mock_session_1234567890"), "localStorage 不得明文保存 sid");
const loadedUrl = await mod.loadRememberedRemoteUrl(credentialService, parsed.key);
assert.equal(loadedUrl, realV4Url);

const scanResult = await mod.scanRemoteControlQr();
assert.equal(scanResult.ok, true);
assert.equal(scanResult.url, realV4Url);
assert.equal(globalThis.__zcodeRemoteQrScanned, undefined, "扫码结束后应清理全局回调");

const clearRes = await mod.clearRemoteControlState(credentialService);
assert.equal(clearRes.ok, true);
assert.equal(clearedSessionCalls, 1);
assert.equal(mod.readRecentRemoteDevices().length, 0);
assert.equal(await mod.loadRememberedRemoteUrl(credentialService, parsed.key), null);
assert.equal(cancelledScanIds.length, 0);

// 6. 验证官方 4.0.0 RPC CRC32 分片 / 重组 / ACK / 校验和破坏 / 重传
const rpcMod = await importTsModule("mobile-runtime/ui/remote-rpc-protocol.ts");
const peerAFrames = [];
const peerBFrames = [];
let protoB;
const protoA = new rpcMod.RemoteRelayRpcProtocol({
  bridgeSessionId: "b-1",
  sendFrame(frame) {
    peerAFrames.push(frame);
    protoB?.acceptPayload(frame);
    return true;
  },
});
protoB = new rpcMod.RemoteRelayRpcProtocol({
  bridgeSessionId: "b-1",
  sendFrame(frame) {
    peerBFrames.push(frame);
    protoA.acceptPayload(frame);
    return true;
  },
});

const receivedBuffers = [];
protoB.protocol.onMessage((buf) => {
  receivedBuffers.push(buf.buffer);
});

const bigPayload = new Uint8Array(1_100_000);
for (let i = 0; i < bigPayload.length; i += 1) {
  bigPayload[i] = (i * 31 + 7) & 0xff;
}
protoA.protocol.send({ buffer: bigPayload });
assert.ok(
  peerAFrames.filter((f) => f.zcode_type === "rpc-frame").length >= 2,
  "超过单帧上限的 1.1MB 负载应被拆分为多个 rpc-frame 分片",
);
assert.equal(receivedBuffers.length, 1);
assert.equal(receivedBuffers[0].length, bigPayload.length);
assert.equal(receivedBuffers[0][12345], bigPayload[12345]);
assert.ok(peerBFrames.some((f) => f.zcode_type === "rpc-frame-ack"), "接收方应自动发送 rpc-frame-ack");

// 破坏 checksum 的帧应拒绝重组并标记 degraded
let degradedFault = null;
protoB.onDegraded((fault) => {
  degradedFault = fault;
});
protoB.acceptPayload({
  zcode_type: "rpc-frame",
  bridgeSessionId: "b-1",
  seq: 99,
  messageSeq: 99,
  fragmentIndex: 0,
  fragmentCount: 1,
  messageBytes: 9,
  checksum: { algorithm: "crc32", value: "00000000" },
  dataBase64: Buffer.from("corrupted").toString("base64"),
});
assert.ok(degradedFault, "CRC32 校验失败应触发 degraded");
assert.equal(receivedBuffers.length, 1, "损坏帧不得交付给上层 ChannelClient");

// 未收到 ack 时应保留 unacknowledged 帧并支持重放
const offlineSent = [];
const protoOffline = new rpcMod.RemoteRelayRpcProtocol({
  bridgeSessionId: "b-off",
  sendFrame(frame) {
    offlineSent.push(frame);
    return true;
  },
});
protoOffline.protocol.send({ buffer: Uint8Array.from([1, 2, 3, 4]) });
assert.equal(offlineSent.length, 1);
const replayed = protoOffline.replayUnacknowledged();
assert.equal(replayed, true);
assert.equal(offlineSent.length, 2);

// 7. 验证官方 4.0.0 Relay HTTP API、WebSocket 握手、以及遗留 auth_challenge 降级
const relayMod = await importTsModule("mobile-runtime/ui/remote-relay-transport.ts");

const mockApiClient = {
  async request(url, init) {
    assert.equal(init.headers.Authorization, `Bearer ${sampleJwt}`);
    if (url.endsWith("/api/v1/remote/device")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          code: 0,
          data: [
            {
              device_sid: "d_rot_new_1",
              device_mid: "00000000-0000-4000-8000-000000000001",
              online: true,
              meta: { name: "Mock-Desktop-PC", version: "4.0.0", platform: "win32" },
            },
          ],
        }),
      };
    }
    if (url.endsWith("/api/v1/remote/token")) {
      const body = JSON.parse(init.body);
      assert.equal(body.role, "terminal");
      return {
        ok: true,
        status: 200,
        json: async () => ({
          code: 0,
          data: {
            token: "relay-ephemeral-token",
          },
        }),
      };
    }
    throw new Error(`Unexpected API call: ${init.method} ${url}`);
  },
};

const deviceList = await relayMod.fetchAccountRemoteDevices(mockApiClient, sampleJwt);
assert.equal(deviceList.length, 1);
assert.equal(deviceList[0].device_sid, "d_rot_new_1");
assert.equal(deviceList[0].online, true);

const relayToken = await relayMod.requestRemoteRelayToken(mockApiClient, sampleJwt);
assert.equal(relayToken, "relay-ephemeral-token");

// Fake WebSocket supporting addEventListener/removeEventListener validating 4.0.0 relay handshake
class MockRelayWebSocket {
  static OPEN = 1;
  static instances = [];
  readyState = 0;
  listeners = new Map();
  sentMessages = [];

  constructor(url) {
    this.url = url;
    MockRelayWebSocket.instances.push(this);
    queueMicrotask(() => {
      this.readyState = 1;
      this.dispatch("open", {});
    });
  }

  addEventListener(type, fn) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type, fn) {
    this.listeners.get(type)?.delete(fn);
  }

  dispatch(type, event) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) {
      fn(event);
    }
  }

  emitJson(obj) {
    this.dispatch("message", { data: JSON.stringify(obj) });
  }

  send(raw) {
    const msg = JSON.parse(raw);
    this.sentMessages.push(msg);
    if (msg.type === "auth_init") {
      if (msg.device_sid === "d_stale_old") {
        this.emitJson({ type: "error", code: "WRONG_PARAM", message: "bad sid" });
        return;
      }
      this.emitJson({ type: "auth_ack", device_sid: msg.device_sid, pair_status: "matched" });
      return;
    }
    if (msg.type === "data" && msg.payload) {
      const p = msg.payload;
      if (p.zcode_type === "bootstrap-request") {
        this.emitJson({
          type: "data",
          payload: {
            zcode_type: "bootstrap-response",
            requestId: p.requestId,
            result: {
              windowControlSessionId: "wcs-1",
              desktopAppVersion: "4.0.0",
              workspaces: [
                {
                  workspacePath: "C:\\Users\\Demo\\.zcode\\workspace\\default",
                  label: "default",
                  kind: "local",
                  connectionState: "connected",
                },
                {
                  workspacePath: "D:\\Projects\\Demo",
                  label: "Demo",
                  kind: "local",
                  connectionState: "connected",
                },
              ],
              mobileViewState: { activeWorkspaceKey: "D:\\Projects\\Demo", updatedAt: Date.now() },
            },
          },
        });
      } else if (p.zcode_type === "workspace-bridge-open") {
        this.emitJson({
          type: "data",
          payload: {
            zcode_type: "workspace-bridge-ready",
            requestId: p.requestId,
            bridgeSessionId: p.bridgeSessionId,
            bridge: {
              bridgeSessionId: p.bridgeSessionId,
              bridgeGeneration: p.bridgeGeneration,
              workspaceKey: p.workspaceKey,
              workspacePath: "D:\\Projects\\Demo",
              kind: "local",
              initialTaskId: "task-42",
            },
          },
        });
      } else if (p.zcode_type === "workspace-list-request") {
        const now = Date.now();
        this.emitJson({
          type: "data",
          payload: {
            zcode_type: "workspace-list-response",
            requestId: p.requestId,
            result: {
              workspaces: [
                {
                  workspacePath: "C:\\Users\\Demo\\.zcode\\workspace\\default",
                  label: "default",
                  kind: "local",
                  connectionState: "connected",
                },
                {
                  workspacePath: "D:\\Projects\\Demo",
                  label: "Demo",
                  kind: "local",
                  connectionState: "connected",
                },
                {
                  workspacePath: "D:\\Projects\\SecondApp",
                  label: "SecondApp",
                  kind: "local",
                  connectionState: "connected",
                },
                {
                  workspacePath: "/home/dev/wsl-repo",
                  workspaceIdentity: "wsl:Ubuntu:/home/dev/wsl-repo",
                  remoteSessionId: "wsl-sess-1",
                  label: "wsl-repo",
                  kind: "remote",
                  connectionState: "connected",
                },
              ],
              tasks: [
                {
                  taskId: "conv-1",
                  title: "独立日常对话任务",
                  workspacePath: "C:\\Users\\Demo\\.zcode\\workspace\\default",
                  workspaceLabel: "default",
                  workspaceKind: "local",
                  createdAt: now - 5000,
                  updatedAt: now - 1000,
                  displayStatus: "idle",
                },
                {
                  taskId: "task-42",
                  title: "Demo 项目主任务",
                  workspacePath: "D:\\Projects\\Demo",
                  workspaceLabel: "Demo",
                  workspaceKind: "local",
                  createdAt: now - 4000,
                  updatedAt: now - 2000,
                  displayStatus: "completed",
                },
                {
                  taskId: "demo-pin",
                  title: "Demo 置顶任务",
                  workspacePath: "D:\\Projects\\Demo",
                  workspaceLabel: "Demo",
                  workspaceKind: "local",
                  createdAt: now - 3000,
                  updatedAt: now - 1500,
                  pinned: true,
                  displayStatus: "idle",
                },
                {
                  taskId: "demo-arch",
                  title: "Demo 已归档任务",
                  workspacePath: "D:\\Projects\\Demo",
                  workspaceLabel: "Demo",
                  workspaceKind: "local",
                  createdAt: now - 8000,
                  updatedAt: now - 6000,
                  archived: true,
                  displayStatus: "completed",
                },
                {
                  taskId: "second-1",
                  title: "SecondApp 任务",
                  workspacePath: "D:\\Projects\\SecondApp",
                  workspaceLabel: "SecondApp",
                  workspaceKind: "local",
                  createdAt: now - 3500,
                  updatedAt: now - 1200,
                  displayStatus: "idle",
                },
                {
                  taskId: "wsl-1",
                  title: "WSL 远端项目任务",
                  workspacePath: "/home/dev/wsl-repo",
                  workspaceIdentity: "wsl:Ubuntu:/home/dev/wsl-repo",
                  remoteSessionId: "wsl-sess-1",
                  workspaceLabel: "wsl-repo",
                  workspaceKind: "remote",
                  createdAt: now - 2500,
                  updatedAt: now - 900,
                  displayStatus: "running",
                },
                {
                  taskId: "orphan-1",
                  title: "仅出现在任务快照里的项目任务",
                  workspacePath: "D:\\Projects\\FromTasksOnly",
                  workspaceLabel: "FromTasksOnly",
                  workspaceKind: "local",
                  createdAt: now - 2200,
                  updatedAt: now - 800,
                  displayStatus: "idle",
                },
              ],
            },
          },
        });
      }
    }
  }

  close() {
    this.readyState = 3;
    this.dispatch("close", { code: 1000, reason: "closed" });
  }
}

assert.equal(relayMod.DEFAULT_RELAY_WS_URL, "wss://zcode.z.ai/api/v1/remote/ws2");
const relayClient = new relayMod.RemoteRelayClient({
  deviceSid: "d_rot_new_1",
  deviceMid: "00000000-0000-4000-8000-000000000001",
  getToken: async () => "relay-ephemeral-token",
  WebSocketCtor: MockRelayWebSocket,
});
relayClient.start();
await relayClient.waitForPaired(2000);
assert.equal(relayClient.getState(), "paired");
const wsInstance = MockRelayWebSocket.instances[0];
assert.ok(wsInstance.url.startsWith("wss://zcode.z.ai/api/v1/remote/ws2?"), `4.0.0 默认应连 ws2，实际: ${wsInstance.url}`);
assert.ok(wsInstance.url.includes("token=relay-ephemeral-token"));
const authInitMsg = wsInstance.sentMessages.find((m) => m.type === "auth_init");
assert.ok(authInitMsg && authInitMsg.device_sid === "d_rot_new_1");
assert.equal(authInitMsg.role, undefined, "4.0.0 ws2 auth_init 不应携带 role 字段");
assert.equal(authInitMsg.meta?.name, "mobile-browser");

const bootReply = await relayClient.requestAppPayload(
  { zcode_type: "bootstrap-request", requestId: "boot-1" },
  (p) => p.zcode_type === "bootstrap-response" && p.requestId === "boot-1",
  2000,
);
assert.equal(bootReply.result.workspaces.length, 2);

// 遗留 auth_challenge 握手验证（默认走 /ws + role=terminal）
let challengeAcked = false;
let legacySawRole = false;
const relayLegacy = new relayMod.RemoteRelayClient({
  deviceSid: "d_legacy_1",
  passHash: "secret-pass-hash",
  WebSocketCtor: class extends MockRelayWebSocket {
    send(raw) {
      const msg = JSON.parse(raw);
      if (msg.type === "auth_init") {
        legacySawRole = msg.role === "terminal";
        this.emitJson({ type: "auth_challenge", nonce: "nonce-xyz" });
        return;
      }
      if (msg.type === "auth_response") {
        challengeAcked = Boolean(msg.proof);
        this.emitJson({ type: "auth_ack", device_sid: msg.device_sid, pair_status: "matched" });
        return;
      }
      super.send(raw);
    }
  },
});
relayLegacy.start();
await relayLegacy.waitForPaired(2000);
const legacyWs = MockRelayWebSocket.instances[MockRelayWebSocket.instances.length - 1];
assert.ok(legacyWs.url.startsWith("wss://zcode.z.ai/ws"), `passHash 遗留模式应连 /ws，实际: ${legacyWs.url}`);
assert.equal(legacySawRole, true, "遗留模式 auth_init 应携带 role=terminal");
assert.equal(challengeAcked, true, "应兼容遗留 auth_challenge 响应");
relayLegacy.dispose();
relayClient.dispose();

async function waitUntil(pred, timeoutMs = 2000, label = "condition") {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitUntil timeout: ${label}`);
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

// 8. 验证 MobileRemoteDesktopManager：凭据复用、持久化连接、本机<->桌面瞬切、sid 自动换新
MockRelayWebSocket.instances.length = 0;
storage.clear();
const mgrMod = await importTsModule("mobile-runtime/ui/remote-desktop-manager.ts");
const mgr = new mgrMod.MobileRemoteDesktopManager({
  apiClient: mockApiClient,
  credentialService,
  oauthService: null,
  localPlatform: {
    selectDirectory: async () => null,
    reportTelemetryEvent: async () => {},
    reportArmsCustomEvent: async () => {},
  },
  deviceId: "mobile-dev-1",
  WebSocketCtor: MockRelayWebSocket,
});

await mgr.refreshAccountDevices();
let snap = mgr.getSnapshot();
assert.equal(snap.needsLocalLogin, false, "已存在本地 zcodejwttoken 不应要求登录");
assert.equal(snap.devices.length, 1);
assert.equal(snap.devices[0].name, "Mock-Desktop-PC");
assert.equal(snap.devices[0].online, true);

await mgr.connectDevice(snap.devices[0].key);
await waitUntil(
  () => (mgr.getActiveRenderBundle()?.workspaces.length ?? 0) >= 5,
  2000,
  "remote bridge + workspace-list-response hydrated",
);
snap = mgr.getSnapshot();
assert.equal(snap.activeMode, "remote");
assert.equal(snap.activeStatus, "paired");
const bundle = mgr.getActiveRenderBundle();
assert.ok(bundle);
assert.ok(bundle.services);
assert.ok(bundle.bridge);
assert.equal(bundle.bridge.workspacePath, "D:\\Projects\\Demo");
assert.equal(bundle.bridge.initialTaskId, "task-42");
assert.equal(
  bundle.platform?.supportsBackgroundHighlighting,
  false,
  "远程平台代理必须禁用后台 WASM 高亮 Worker 池以防切换卡顿",
);
const defaultWs = bundle.workspaces.find((w) => w.label === "default");
assert.equal(
  defaultWs?.workspacePurpose,
  "conversation",
  "桌面端未标注 workspacePurpose 的 .zcode/workspace/default 必须自动归一为 conversation 任务工作区",
);
const projectWorkspaces = bundle.workspaces.filter((w) => w.workspacePurpose !== "conversation");
assert.deepEqual(
  projectWorkspaces.map((w) => w.label),
  ["Demo", "SecondApp", "wsl-repo"],
  "旧桥接只展示桌面明确列出的项目；任务自己的目录不能凭空变成项目",
);

// 严格校验跨工作区任务与项目隔离：任务区只返回 default 对话任务，置顶/归档/非桥接项目互不串读
const convList = await bundle.services.windowControllerService.listTaskList({
  kind: "timeline",
  workspaceScopes: [{ workspacePath: "C:\\Users\\Demo\\.zcode\\workspace\\default" }],
  sortBy: "updated",
});
assert.deepEqual(
  convList.items.map((t) => t.taskId),
  ["conv-1"],
  "任务区只能包含对话工作区任务，不得混入当前桥接项目任务",
);

const secondProjList = await bundle.services.zcodeTaskService.listTasks({
  workspacePath: "D:\\Projects\\SecondApp",
});
assert.deepEqual(
  secondProjList.map((t) => t.taskId),
  ["second-1"],
  "非桥接桌面项目应从 workspace-list 快照返回自身任务",
);

const wslProjList = await bundle.services.zcodeTaskService.listTasks({
  workspacePath: "/home/dev/wsl-repo",
  workspaceIdentity: "wsl:Ubuntu:/home/dev/wsl-repo",
});
assert.deepEqual(
  wslProjList.map((t) => t.taskId),
  ["wsl-1"],
  "桌面上的 WSL/SSH 远端项目应准确返回自身任务",
);

const pinnedAll = await bundle.services.windowControllerService.listTaskList({
  kind: "pinned",
  workspaceScopes: bundle.workspaces.map((w) => ({
    workspacePath: w.workspacePath,
    ...(w.workspaceIdentity ? { workspaceIdentity: w.workspaceIdentity } : {}),
  })),
  sortBy: "updated",
});
assert.ok(
  pinnedAll.items.every((t) => t.taskId !== "conv-1" && t.taskId !== "second-1" && t.taskId !== "wsl-1"),
  "置顶列表不得混入未置顶任务",
);

const archivedNonBridged = await bundle.services.zcodeTaskService.listArchivedTasks({
  workspacePath: "D:\\Projects\\SecondApp",
});
assert.deepEqual(archivedNonBridged, [], "非桥接项目无归档任务时应返回空数组而不抛错");

const nonBridgedIdxAck = await bundle.services.zcodeAgentService.subscribeSessionsIndexV4({
  workspacePath: "D:\\Projects\\SecondApp",
});
assert.ok(nonBridgedIdxAck?.ack?.subscriptionId, "非桥接项目订阅 sessions-index 应安全返回 no-op ack");

// 验证 workspace-list-updated 实时推送新增项目并通知 Controller 订阅者
let controllerFrames = 0;
const ctrlSub = bundle.services.windowControllerService.onDynamicControllerFrame()(() => {
  controllerFrames += 1;
});
await bundle.services.windowControllerService.subscribeControllerV4({
  topic: "controller.tasks-index",
  visibility: "foreground",
});
await waitUntil(() => controllerFrames >= 1, 1000, "initial controller snapshot frame");
const prevFrames = controllerFrames;
const mgrWsLive = MockRelayWebSocket.instances[0];
mgrWsLive.emitJson({
  type: "data",
  payload: {
    zcode_type: "workspace-list-updated",
    result: {
      workspaces: [
        ...bundle.workspaces,
        {
          workspacePath: "D:\\Projects\\LiveAdded",
          label: "LiveAdded",
          kind: "local",
          connectionState: "connected",
        },
      ],
      tasks: [
        {
          taskId: "live-1",
          title: "新增项目实时任务",
          workspacePath: "D:\\Projects\\LiveAdded",
          workspaceLabel: "LiveAdded",
          workspaceKind: "local",
          createdAt: Date.now(),
          updatedAt: Date.now(),
          displayStatus: "idle",
        },
      ],
    },
  },
});
await waitUntil(
  () => controllerFrames > prevFrames && mgr.getActiveRenderBundle()?.workspaces.some((w) => w.label === "LiveAdded"),
  1000,
  "workspace-list-updated reflected in workspaces and controller frames",
);
ctrlSub.dispose();
// 未桥接可选服务面上的订阅与缺失方法调用应安全降级，不得抛错打崩远程界面
const unsubOptional = bundle.services.hooksService?.onDidChange?.(() => {});
assert.equal(typeof unsubOptional?.dispose, "function");
unsubOptional.dispose();

// workspacePurpose 纯函数回归：本地/持久化 default 路径归入任务，不进入项目列表
const wpMod = await importTsModule("zcode/packages/ui/src/lib/workspacePurpose.ts");
assert.equal(wpMod.isDefaultConversationWorkspacePath("/data/zcode/.zcode/workspace/default"), true);
assert.equal(wpMod.isDefaultConversationWorkspacePath("C:\\Users\\Alice\\.zcode\\workspace\\default\\"), true);
assert.equal(wpMod.isDefaultConversationWorkspacePath("D:\\Projects\\default"), false);
const partitioned = wpMod.partitionWorkspaceTabsByPurpose([
  { id: "t1", workspacePath: "/home/u/.zcode/workspace/default" },
  { id: "t2", workspacePath: "D:\\Projects\\Demo" },
]);
assert.equal(partitioned.conversationWorkspaceTabs.length, 1);
assert.equal(partitioned.conversationWorkspaceTabs[0].id, "t1");
assert.equal(partitioned.projectWorkspaceTabs.length, 1);
assert.equal(partitioned.projectWorkspaceTabs[0].id, "t2");
const mgrWs = MockRelayWebSocket.instances[0];
assert.ok(mgrWs.url.startsWith("wss://zcode.z.ai/api/v1/remote/ws2?"), "Manager 默认应连接 ws2");
const sentBootstrap = mgrWs.sentMessages.find((m) => m.type === "data" && m.payload?.zcode_type === "bootstrap-request");
const sentBridgeOpen = mgrWs.sentMessages.find((m) => m.type === "data" && m.payload?.zcode_type === "workspace-bridge-open");
assert.ok(typeof sentBootstrap?.payload?.terminalClientSessionId === "string", "bootstrap-request 应携带 terminalClientSessionId");
assert.equal(
  sentBridgeOpen?.payload?.terminalClientSessionId,
  sentBootstrap?.payload?.terminalClientSessionId,
  "workspace-bridge-open 应复用同一 terminalClientSessionId",
);

// localStorage v2 不得泄密 sid
const persistedV2 = storage.get("zcode-mobile.remote-devices.v2") ?? "";
assert.ok(persistedV2.includes("Mock-Desktop-PC"));
assert.ok(!persistedV2.includes("d_rot_new_1"), "v2 设备列表不得泄漏 device_sid");

// 切回本机：仅切换 activeMode，桌面会话保持 paired
mgr.selectLocal();
assert.equal(mgr.getSnapshot().activeMode, "local");
assert.equal(mgr.getActiveRenderBundle(), null);
assert.equal(mgr.getSnapshot().devices[0].status, "paired", "切回本机后应保持远程桌面持久连接");

// 模拟桌面重启更换 sid 时的 mid 自动换新恢复
keystore.set("mobile:remote-control:sid:mid:00000000-0000-4000-8000-000000000001", "d_stale_old");
const mgrRotate = new mgrMod.MobileRemoteDesktopManager({
  apiClient: mockApiClient,
  credentialService,
  oauthService: null,
  localPlatform: {
    selectDirectory: async () => null,
    reportTelemetryEvent: async () => {},
    reportArmsCustomEvent: async () => {},
  },
  deviceId: "mobile-dev-1",
  WebSocketCtor: MockRelayWebSocket,
});
await mgrRotate.connectByUrl(
  "https://zcode.z.ai/remote/v4?sid=d_stale_old&mid=00000000-0000-4000-8000-000000000001&name=Mock-Desktop-PC&app_version=4.0.0",
);
await waitUntil(() => mgrRotate.getSnapshot().activeStatus === "paired" && Boolean(mgrRotate.getActiveRenderBundle()?.bridge), 2000, "rotated session paired");
assert.equal(mgrRotate.getSnapshot().activeStatus, "paired", "旧 sid 失效后应按 mid 自动换新重连");
assert.equal(
  keystore.get("mobile:remote-control:sid:mid:00000000-0000-4000-8000-000000000001"),
  "d_rot_new_1",
  "换新后的 sid 应回写 Keystore",
);

// 删除已连接过的账号同步设备后，再次刷新不得死灰复燃；重新扫码后可恢复
const devKeyToDelete = "mid:00000000-0000-4000-8000-000000000001";
await mgrRotate.removeSavedDevice(devKeyToDelete);
assert.equal(mgrRotate.getSnapshot().devices.length, 0, "删除后应立即从列表移除");
await mgrRotate.refreshAccountDevices();
assert.equal(mgrRotate.getSnapshot().devices.length, 0, "刷新账号设备后已删除设备不得重新冒出");
await mgrRotate.connectByUrl(
  "https://zcode.z.ai/remote/v4?sid=d_rot_new_1&mid=00000000-0000-4000-8000-000000000001&name=Mock-Desktop-PC&app_version=4.0.0",
);
assert.equal(mgrRotate.getSnapshot().devices.length, 1, "重新扫码后应解除隐藏并恢复设备");

mgr.dispose();
mgrRotate.dispose();

// 新版桌面仅在 workspace-list 返回当前任务目录，项目与任务归属必须经真实 RPC 通道装配。
const { ChannelServer, Emitter, Event, ProxyChannel } = await importTsModule("zcode/packages/rpc/src/index.ts");
const projectChanges = new Emitter();
let currentTree = {
  projects: [
    { id: "project-a", hostId: "local", name: "真实项目 A" },
    { id: "project-b", hostId: "local", name: "无任务项目 B", roots: [] },
    { id: "project-c", hostId: "local", name: "未打开项目 C" },
  ],
  tasks: [
    { taskId: "unassigned", hostId: "local", projectId: null, title: "独立任务", workspacePath: "D:\\task-worktree" },
    { taskId: "owned", hostId: "local", projectId: "project-a", title: "项目任务", workspacePath: "D:\\task-worktree" },
  ],
};
const memberDirectory = {
  hosts: [{ id: "source-a" }, { id: "source-offline" }],
  entries: [
    { id: "old-entry", hostId: "source-a", projectId: null, name: "旧目录", legacyWorkspace: { workspacePath: "/source/project" } },
    { id: "offline-entry", hostId: "source-offline", projectId: "offline-project", name: "离线项目" },
  ],
};
let sourceOffline = false;
let finishSlowRead;
const memberTree = {
  projects: [{ id: "project-a", hostId: "source-a", name: "远端同 ID 项目", roots: [{ rootPath: "/source/project" }] }],
  tasks: [{ taskId: "source-task", hostId: "source-a", projectId: null, title: "远端独立任务", workspacePath: "/source/default" }],
};

class DirectoryRelayWebSocket extends MockRelayWebSocket {
  send(raw) {
    const msg = JSON.parse(raw);
    const payload = msg.payload;
    if (payload && this.peer?.acceptPayload(payload)) return;
    if (payload?.zcode_type !== "workspace-bridge-open") {
      if (payload?.zcode_type === "workspace-list-request") {
        this.emitJson({ type: "data", payload: {
          zcode_type: "workspace-list-response",
          requestId: payload.requestId,
          result: { workspaces: [
            { workspacePath: "D:\\Projects\\Demo", label: "task-tab-1", kind: "local" },
            { workspacePath: "D:\\task-worktree", label: "task-tab-2", kind: "local" },
          ] },
        } });
      } else super.send(raw);
      return;
    }
    super.send(raw);
    this.host?.dispose();
    this.peer?.dispose();
    this.peer = new rpcMod.RemoteRelayRpcProtocol({
      bridgeSessionId: payload.bridgeSessionId,
      bridgeGeneration: payload.bridgeGeneration,
      sendFrame: (frame) => {
        queueMicrotask(() => this.emitJson({ type: "data", payload: frame }));
        return true;
      },
    });
    this.host = new ChannelServer(this.peer.protocol, "", 10);
    this.host.registerChannel("project", ProxyChannel.fromService({ async readTree(input) {
      if (input?.hostId === "source-offline") {
        return new Promise(resolve => { finishSlowRead = resolve; });
      }
      if (input?.hostId === "source-a" && sourceOffline) throw new Error("offline");
      return input?.hostId === "source-a" ? memberTree : currentTree;
    } }));
    this.host.registerChannel("remote-projects", ProxyChannel.fromService({ async readDirectory() { return memberDirectory; } }));
    this.host.registerChannel("broadcast", ProxyChannel.fromService({ onMessage: projectChanges.event }));
    this.host.registerChannel("zcode-task", ProxyChannel.fromService({ onDynamicWorkspaceEvent: () => Event.None }));
    this.host.registerChannel("file", ProxyChannel.fromService({ async ensureConversationWorkspace() { return { path: "D:\\task-worktree" }; } }));
    this.host.registerChannel("setting", ProxyChannel.fromService({ async get() { return {}; } }));
  }

  close(...args) {
    this.host?.dispose();
    this.peer?.dispose();
    super.close(...args);
  }
}

const directoryManager = new mgrMod.MobileRemoteDesktopManager({
  apiClient: mockApiClient,
  credentialService,
  oauthService: null,
  localPlatform: {},
  deviceId: "directory-fixture",
  WebSocketCtor: DirectoryRelayWebSocket,
});
try {
  await directoryManager.connectByUrl(realV4Url);
  await waitUntil(() => directoryManager.getSnapshot().projectDirectory?.tasks.some(t => t.taskId === "source-task"), 2000, "modern project directory");
  const directory = directoryManager.getSnapshot().projectDirectory;
  assert.deepEqual(directory.projects.map((p) => [p.hostId, p.id]), [
    ["local", "project-a"], ["local", "project-b"], ["local", "project-c"],
    ["source-a", "project-a"], ["source-offline", "offline-project"],
  ]);
  assert.equal(directory.projects.find((p) => p.hostId === "source-offline").offline, true);
  assert.deepEqual(directory.tasks.map((t) => [t.taskId, t.projectId]), [
    ["unassigned", null], ["owned", "project-a"], ["source-task", null],
  ]);
  assert.ok(finishSlowRead, "慢主机不应阻塞正常主机");
  const releaseObsoleteRead = finishSlowRead;
  memberTree.tasks.push({ ...memberTree.tasks[0], taskId: "legacy-owned", projectId: "project-a" });
  projectChanges.fire({ channel: "state:projects" });
  const snapshot = () => directoryManager.getSnapshot().projectDirectory;
  const member = () => snapshot().projects.find(p => p.hostId === "source-a");
  await waitUntil(() => snapshot().tasks.some(t => t.taskId === "legacy-owned"), 2000, "refresh while another host stalls");
  sourceOffline = true;
  projectChanges.fire({ channel: "state:projects" });
  await waitUntil(() => member()?.offline, 2000, "legacy project offline");
  assert.equal(member().id, "project-a");
  assert.ok(snapshot().tasks.some(t => t.taskId === "legacy-owned"));
  sourceOffline = false;
  projectChanges.fire({ channel: "state:projects" });
  await waitUntil(() => member()?.offline === false, 2000, "legacy project recovered");
  releaseObsoleteRead({ projects: [{ hostId: "source-offline", id: "offline-project", name: "stale" }], tasks: [] });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.ok(!snapshot().projects.some(p => p.name === "stale"));
  const directorySocket = MockRelayWebSocket.instances.findLast((ws) => ws instanceof DirectoryRelayWebSocket);
  await directoryManager.openRemoteProjectTarget({ projectId: "project-b", hostId: "local" });
  const projectRequest = directorySocket.sentMessages.findLast((m) => m.payload?.project)?.payload;
  assert.deepEqual(projectRequest.project, { projectId: "project-b", hostId: "local" });
  await directoryManager.openRemoteProjectTarget(directory.tasks[0]);
  const taskRequest = directorySocket.sentMessages.findLast((m) => m.payload?.taskHostId)?.payload;
  assert.equal(taskRequest.taskId, "unassigned");
  assert.equal(taskRequest.workspaceKey, directory.tasks[0].workspacePath);
  const updatedProject = { id: "project-d", hostId: "local", name: "新项目 D" };
  currentTree = { ...currentTree, projects: [...currentTree.projects, updatedProject] };
  projectChanges.fire({ channel: "state:projects" });
  await waitUntil(() => directoryManager.getSnapshot().projectDirectory?.projects.length === 6, 2000, "live project directory");
} finally {
  directoryManager.dispose();
  projectChanges.dispose();
}

// 8b. 验证 Android 原生 WebSocket 桥适配器（绕过 WebView Origin 403）
const wsBridgeLog = [];
globalThis.zcodeRemoteControl.wsConnect = (id, url) => {
  wsBridgeLog.push({ op: "connect", id, url });
  queueMicrotask(() => {
    globalThis.__zcodeRemoteWsEvent?.(JSON.stringify({ id, type: "open" }));
  });
  return JSON.stringify({ ok: true });
};
globalThis.zcodeRemoteControl.wsSend = (id, text) => {
  wsBridgeLog.push({ op: "send", id, text });
  queueMicrotask(() => {
    globalThis.__zcodeRemoteWsEvent?.(JSON.stringify({ id, type: "message", data: `echo:${text}` }));
  });
  return JSON.stringify({ ok: true });
};
globalThis.zcodeRemoteControl.wsClose = (id, code, reason) => {
  wsBridgeLog.push({ op: "close", id, code, reason });
  return JSON.stringify({ ok: true });
};
const nativeWsMod = await importTsModule("mobile-runtime/ui/native-relay-websocket.ts");
const NativeWsCtor = nativeWsMod.createAndroidRelayWebSocketCtor();
assert.ok(NativeWsCtor, "存在 wsConnect/wsSend/wsClose 时应返回原生 WebSocket 适配器");
const nativeWs = new NativeWsCtor("wss://zcode.z.ai/ws?token=t1&mid=m1");
let nativeOpened = false;
let nativeEcho = "";
nativeWs.addEventListener("open", () => {
  nativeOpened = true;
  nativeWs.send("ping-1");
});
nativeWs.addEventListener("message", (ev) => {
  nativeEcho = ev.data;
});
await waitUntil(() => nativeOpened && nativeEcho === "echo:ping-1", 1000, "native ws open & echo");
nativeWs.close(1000, "done");
assert.ok(wsBridgeLog.some((x) => x.op === "close" && x.code === 1000));

// 9. 验证冷启动加速优化：Credential 内存直通缓存 + Git 非仓库快速路径
let nativeLoadCount = 0;
let nativeStore = new Map([["zcodejwttoken", "cached-jwt"]]);
globalThis.zcodeCredentials = {
  call(requestJson) {
    const req = JSON.parse(requestJson);
    if (req.op === "load") {
      nativeLoadCount += 1;
      return JSON.stringify({ ok: true, value: nativeStore.get(req.key) ?? null });
    }
    if (req.op === "save") {
      nativeStore.set(req.key, req.value);
      return JSON.stringify({ ok: true });
    }
    if (req.op === "remove") {
      nativeStore.delete(req.key);
      return JSON.stringify({ ok: true });
    }
    return JSON.stringify({ ok: false });
  },
};
const credMod = await importTsModule("mobile-runtime/ui/credentials.ts");
const credSvc = credMod.createMobileCredentialService();
for (let i = 0; i < 5; i += 1) {
  assert.equal(await credSvc.load("zcodejwttoken"), "cached-jwt");
}
assert.equal(nativeLoadCount, 1, "同一 key 多次 load 应命中内存写穿缓存，只过 1 次 JNI");
await credSvc.save("fresh-key", "fresh-val");
assert.equal(await credSvc.load("fresh-key"), "fresh-val");
assert.equal(nativeLoadCount, 1, "save 后 load 应直接命中内存缓存");

const gitMod = await importTsModule("mobile-runtime/ui/git-service.ts");
const gitSvc = gitMod.createMobileGitService();
const repoInfo = await gitSvc.getWorkspaceRepositoryInfo({ workspacePath: "/nonexistent-work-dir-for-git-test" });
assert.equal(repoInfo.kind, "not-repository", "无 .git 目录时应走快速路径直接返回 not-repository");
const repoSummary = await gitSvc.getRepositorySummary({ workspacePath: "/nonexistent-work-dir-for-git-test" });
assert.equal(repoSummary.isRepository, false);

console.log("remote-control-smoke: PASS");
