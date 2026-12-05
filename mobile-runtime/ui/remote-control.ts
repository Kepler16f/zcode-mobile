// 手机端远程控制桌面逻辑的端侧出口：直接复用共享 UI 层的单一事实实现，
// 避免在 mobile-runtime 与 packages/ui 之间维护两份 URL 白名单或凭据注入脚本。
export {
  DEFAULT_REMOTE_CONTROL_URL,
  buildRemoteControlAuthInjectionScript,
  clearRemoteControlState,
  isTrustedRemoteControlUrl,
  loadRememberedRemoteUrl,
  openRemoteControlSession,
  parseRemoteControlDevice,
  readRecentRemoteDevices,
  redactRemoteControlUrl,
  rememberRemoteDevice,
  removeRememberedRemoteDevice,
  scanRemoteControlQr,
  type ParsedRemoteControlDevice,
  type RecentRemoteControlDevice,
  type RemoteControlCredentialStore,
  type RemoteQrScanResult,
} from "../../zcode/packages/ui/src/settings/mobileRemoteControlFlow.js";
