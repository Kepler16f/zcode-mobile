# 移动端远程控制桌面（方案 A 升级：原生直连 4.0.0 Relay + 无感侧栏切换 + 凭据复用）

手机端在**不修改桌面端 ZCode 客户端**的前提下，优先通过本机已登录的 `zcodejwttoken` 直连官方 4.0.0 Relay（`GET /api/v1/remote/device`、`POST /api/v1/remote/token`、`wss://zcode.z.ai/api/v1/remote/ws2?token=...&mid=...`（兼容遗留 passHash 二维码走 `/ws`）、`rpc-frame`/`rpc-frame-ack` CRC32 分片协议 + `ChannelClient` + `RemoteServiceAccess`），将桌面端工作区与会话实时渲染到移动端原生的 `<Root>` 主界面中，并保留官方隔离 WebView 容器作为备用兜底入口。

## 核心能力

- **复用本机登录凭据（零二次登录）**：自动读取端侧 Keystore 中本机 ZCode 登录后的 `zcodejwttoken` 调用官方设备发现与 Relay 换票接口；WebView 备用路径亦会注入完整同源凭据（含 `oauth:active_provider` 归一化与 `oauth:<provider>:user_info`）。
- **左侧栏顶部一键切换目标**：在左侧边栏顶部提供目标选择器（`MobileTargetSwitcher`），默认选中**本机**，展示已保存桌面及同账号在线桌面，实时显示**本机 / 已连接 / 连接中 / 已断开 / 在线 / 离线**状态，支持一键连接、重连、扫码添加、断开连接与移除记录。
- **持久连接与瞬时切换**：`MobileRemoteDesktopManager` 在本机 ⇄ 远程桌面切换时保持已有远程 WebSocket 与 RPC 通道不断开（`selectLocal()` 仅切换当前激活视图），并支持前后台切换与网络恢复后的 `rpc-frame` 未确认重传、以及桌面重启换发 `sid` 后按 `device_mid` 自动换新。
- **无感一体化渲染**：选中已连接桌面后直接在当前 App 内复用 `<Root>` 渲染桌面工作区列表、任务列表与对话内容，不再单独跳转到网页壳；桌面侧栏点击其它工作区时自动通过 `workspace-bridge-open` 切换远端工作区上下文。

## 关键约束

- **严格源白名单与脱敏**：JS 侧（`mobileRemoteControlFlow.ts`、`remote-relay-transport.ts`）与原生侧（`RemoteControlUrlPolicy`）必须执行一致的 HTTPS 白名单校验，仅放行 `https://zcode.z.ai` 下的 `/remote`、`/remote/...`、`/cn/remote`、`/cn/remote/...`；严禁在日志、错误文案或 `localStorage`（`zcode-mobile.remote-devices.v2`）中明文写入 `sid`、`zcodejwttoken` 或 `relayToken`，`sid` 仅存 Android Keystore。
- **隔离 WebView 容器安全边界**：作为网页备用路径的 `RemoteControlActivity` 绝不注入 `zcodeFs`、`zcodeExec`、`zcodeSqlite`、`zcodeCredentials`、`zcodeModelHttp`、`zcodeGitHttp`、`zcodeDevice` 等本机敏感桥；外链一律交系统浏览器打开；清理远控会话仅调用 `WebStorage.deleteOrigin("https://zcode.z.ai")`。
- **内置轻量扫码**：`QrScanActivity` 基于原生 Camera2 + ZXing core（无 GMS 依赖），支持相机实时扫描与相册选图识别。
- **桌面端无影响**：UI 入口与顶部选择器通过 `useMobileTargetController()` / `getRemoteControlBridge()` 门控，桌面与普通 Web 端自动返回 `null` 不渲染。

## 验证方式

- `node mobile-runtime/build/remote-control-smoke.mjs`
- `node mobile-runtime/build/bridge-contract-check.mjs`
- `node mobile-runtime/build/startup-settings-smoke.mjs`
- `./gradlew :app:testDebugUnitTest`（`RemoteControlTest`）
