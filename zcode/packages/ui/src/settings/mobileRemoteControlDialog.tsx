import { useCallback, useEffect, useState } from "react";
import {
  ExternalLink,
  Link2,
  Loader2,
  MonitorSmartphone,
  QrCode,
  Trash2,
} from "lucide-react";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { useServices } from "@/hooks/useServices.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { getRemoteControlBridge } from "@/settings/mobileAppBridge.js";
import {
  DEFAULT_REMOTE_CONTROL_URL,
  clearRemoteControlState,
  isTrustedRemoteControlUrl,
  loadRememberedRemoteUrl,
  openRemoteControlSession,
  readRecentRemoteDevices,
  removeRememberedRemoteDevice,
  scanRemoteControlQr,
  type RecentRemoteControlDevice,
} from "@/settings/mobileRemoteControlFlow.js";
import { useMobileTargetController } from "@/settings/mobileTargetController.js";

function isDocumentDark(): boolean {
  if (typeof document === "undefined") return true;
  return document.documentElement.classList.contains("dark");
}

export function MobileRemoteControlDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { intl, locale } = useZCodeIntl();
  const { credentialService } = useServices();
  const targetBinding = useMobileTargetController();
  const targetController = targetBinding?.controller ?? null;
  const nativeDevices = targetBinding?.snapshot.devices ?? [];
  const [urlInput, setUrlInput] = useState("");
  const [recentDevices, setRecentDevices] = useState<RecentRemoteControlDevice[]>([]);
  const [busy, setBusy] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    if (targetController) {
      void targetController.refreshAccountDevices();
    } else {
      setRecentDevices(readRecentRemoteDevices());
    }
  }, [open, targetController]);

  const launchUrl = useCallback(
    async (targetUrl: string, title?: string) => {
      setError(null);
      const trimmed = targetUrl.trim();
      if (!isTrustedRemoteControlUrl(trimmed)) {
        setError(intl.formatMessage({ id: "mobileRemoteControl.invalidUrl" }));
        return;
      }
      setBusy(true);
      try {
        if (targetController) {
          const result = await targetController.connectByUrl(trimmed);
          if (!result.ok) {
            setError(result.error ?? intl.formatMessage({ id: "mobileRemoteControl.openFailed" }));
            return;
          }
          setUrlInput("");
          onOpenChange(false);
          return;
        }
        const result = await openRemoteControlSession({
          url: trimmed,
          credentialService,
          dark: isDocumentDark(),
          locale,
          title,
        });
        if (!result.ok) {
          setError(result.error ?? intl.formatMessage({ id: "mobileRemoteControl.openFailed" }));
          return;
        }
        setRecentDevices(readRecentRemoteDevices());
        setUrlInput("");
        onOpenChange(false);
      } finally {
        setBusy(false);
      }
    },
    [credentialService, intl, locale, onOpenChange, targetController],
  );

  const handleOpenWebPortal = useCallback(async () => {
    setError(null);
    setBusy(true);
    try {
      const result = targetController
        ? await targetController.openWebFallback()
        : await openRemoteControlSession({
            url: DEFAULT_REMOTE_CONTROL_URL,
            credentialService,
            dark: isDocumentDark(),
            locale,
          });
      if (!result.ok) {
        setError(result.error ?? intl.formatMessage({ id: "mobileRemoteControl.openFailed" }));
        return;
      }
      onOpenChange(false);
    } finally {
      setBusy(false);
    }
  }, [credentialService, intl, locale, onOpenChange, targetController]);

  const handleScanQr = useCallback(async () => {
    setError(null);
    setScanning(true);
    try {
      if (targetController) {
        const result = await targetController.scanAndConnect();
        if (result.cancelled) return;
        if (!result.ok) {
          setError(result.error ?? intl.formatMessage({ id: "mobileRemoteControl.scanFailed" }));
          return;
        }
        onOpenChange(false);
        return;
      }
      const scan = await scanRemoteControlQr();
      if (scan.cancelled) return;
      if (!scan.ok || !scan.url) {
        setError(scan.error ?? intl.formatMessage({ id: "mobileRemoteControl.scanFailed" }));
        return;
      }
      await launchUrl(scan.url);
    } finally {
      setScanning(false);
    }
  }, [intl, launchUrl, onOpenChange, targetController]);

  const handleReconnectDevice = useCallback(
    async (device: RecentRemoteControlDevice) => {
      setError(null);
      setBusy(true);
      try {
        if (targetController) {
          await targetController.connectDevice(device.key);
          onOpenChange(false);
          return;
        }
        const savedUrl = await loadRememberedRemoteUrl(credentialService, device.key);
        if (!savedUrl) {
          setError(intl.formatMessage({ id: "mobileRemoteControl.sessionExpired" }));
          return;
        }
        await launchUrl(savedUrl, device.name);
      } finally {
        setBusy(false);
      }
    },
    [credentialService, intl, launchUrl, onOpenChange, targetController],
  );

  const handleRemoveDevice = useCallback(
    async (key: string) => {
      if (targetController) {
        await targetController.removeSavedDevice(key);
        return;
      }
      const next = await removeRememberedRemoteDevice(credentialService, key);
      setRecentDevices(next);
    },
    [credentialService, targetController],
  );

  const handleClearCache = useCallback(async () => {
    setError(null);
    setBusy(true);
    try {
      if (targetController) {
        for (const dev of nativeDevices) {
          if (dev.saved) {
            await targetController.removeSavedDevice(dev.key);
          }
        }
      }
      await clearRemoteControlState(credentialService);
      setRecentDevices([]);
    } finally {
      setBusy(false);
    }
  }, [credentialService, nativeDevices, targetController]);

  const displayedDevices = targetController ? nativeDevices : recentDevices;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100vh-4rem)] max-w-md overflow-y-auto rounded-2xl p-5">
        <DialogHeader className="space-y-2 pr-6">
          <div className="flex items-center gap-2.5">
            <div className="flex size-10 shrink-0 items-center justify-center rounded-lg border border-border bg-surface text-primary">
              <MonitorSmartphone className="size-5" />
            </div>
            <div className="min-w-0 space-y-0.5">
              <DialogTitle>
                {intl.formatMessage({ id: "mobileRemoteControl.title" })}
              </DialogTitle>
              <DialogDescription>
                {intl.formatMessage({ id: "mobileRemoteControl.description" })}
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        <div className="mt-4 space-y-4">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <Button
              type="button"
              size="lg"
              disabled={busy || scanning}
              onClick={() => void handleScanQr()}
              data-testid="mobile-remote-control-scan-button"
              className="w-full justify-center gap-2"
            >
              {scanning ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <QrCode className="size-4" />
              )}
              {intl.formatMessage({ id: "mobileRemoteControl.scanQr" })}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="lg"
              disabled={busy || scanning}
              onClick={() => void handleOpenWebPortal()}
              data-testid="mobile-remote-control-portal-button"
              className="w-full justify-center gap-2"
            >
              <ExternalLink className="size-4" />
              {intl.formatMessage({ id: "mobileRemoteControl.openOfficialPortal" })}
            </Button>
          </div>

          <div className="space-y-2 rounded-xl border border-border bg-surface/50 p-3">
            <div className="flex items-center gap-1.5 text-ui-xs font-medium text-foreground-subtle">
              <Link2 className="size-3.5" />
              {intl.formatMessage({ id: "mobileRemoteControl.pasteLinkLabel" })}
            </div>
            <div className="flex items-center gap-2">
              <Input
                value={urlInput}
                onChange={(event) => setUrlInput(event.target.value)}
                placeholder="https://zcode.z.ai/remote/v4?..."
                disabled={busy || scanning}
                className="min-w-0 flex-1"
                data-testid="mobile-remote-control-url-input"
              />
              <Button
                type="button"
                variant="outline"
                disabled={busy || scanning || !urlInput.trim()}
                onClick={() => void launchUrl(urlInput)}
                data-testid="mobile-remote-control-connect-button"
              >
                {intl.formatMessage({ id: "mobileRemoteControl.connect" })}
              </Button>
            </div>
          </div>

          {error ? (
            <p
              role="alert"
              className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-ui-xs text-destructive"
            >
              {error}
            </p>
          ) : null}

          {displayedDevices.length > 0 ? (
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-ui-xs font-medium text-foreground-subtle">
                  {intl.formatMessage({ id: "mobileRemoteControl.recentDevices" })}
                </span>
                <button
                  type="button"
                  onClick={() => void handleClearCache()}
                  disabled={busy}
                  className="text-ui-xs text-foreground-subtle hover:text-foreground"
                >
                  {intl.formatMessage({ id: "mobileRemoteControl.clearSessions" })}
                </button>
              </div>
              <div className="space-y-1.5">
                {displayedDevices.map((device) => (
                  <div key={device.key} className="flex items-center gap-2 rounded-lg border border-border bg-card px-3 py-2">
                    <button
                      type="button"
                      disabled={busy || scanning}
                      onClick={() =>
                        void handleReconnectDevice({
                          key: device.key,
                          name: device.name,
                          mid: device.mid ?? null,
                          appVersion: device.appVersion ?? null,
                          lastConnectedAt: "lastConnectedAt" in device && typeof device.lastConnectedAt === "number" ? device.lastConnectedAt : Date.now(),
                        })
                      }
                      className="min-w-0 flex-1 text-left"
                    >
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-ui-base font-medium text-foreground">{device.name}</span>
                        {device.appVersion ? (
                          <span className="shrink-0 rounded-full border border-border px-1.5 py-0.5 text-ui-xs text-foreground-subtle">v{device.appVersion}</span>
                        ) : null}
                      </div>
                    </button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      disabled={busy}
                      aria-label={intl.formatMessage({ id: "mobileRemoteControl.removeDevice" })}
                      onClick={() => void handleRemoveDevice(device.key)}
                    >
                      <Trash2 className="size-3.5 text-foreground-subtle" />
                    </Button>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** 手机端侧栏底部快捷入口：仅在 Android 端存在 zcodeRemoteControl 桥时渲染。 */
export function MobileRemoteControlTrigger() {
  const { intl } = useZCodeIntl();
  const bridge = getRemoteControlBridge();
  const [open, setOpen] = useState(false);
  if (!bridge) return null;
  const label = intl.formatMessage({ id: "mobileRemoteControl.trigger" });
  return (
    <>
      <ControlHintTooltip title={label}>
        <Button type="button" variant="ghost" size="icon-lg" aria-label={label} data-testid="mobile-remote-control-trigger" onClick={() => setOpen(true)}>
          <MonitorSmartphone className="size-4" />
        </Button>
      </ControlHintTooltip>
      <MobileRemoteControlDialog open={open} onOpenChange={setOpen} />
    </>
  );
}

/** 设置 → 常规里的远程控制桌面入口：仅在 Android 端存在 zcodeRemoteControl 桥时渲染。 */
export function MobileRemoteControlSettingsRow() {
  const { intl } = useZCodeIntl();
  const bridge = getRemoteControlBridge();
  const [open, setOpen] = useState(false);
  if (!bridge) return null;
  return (
    <>
      <SettingsRow
        label={intl.formatMessage({ id: "mobileRemoteControl.title" })}
        description={intl.formatMessage({ id: "mobileRemoteControl.description" })}
        control={
          <Button type="button" variant="outline" size="lg" data-testid="settings-mobile-remote-control-button" onClick={() => setOpen(true)}>
            <MonitorSmartphone className="size-4" />
            {intl.formatMessage({ id: "mobileRemoteControl.openEntry" })}
          </Button>
        }
      />
      <MobileRemoteControlDialog open={open} onOpenChange={setOpen} />
    </>
  );
}
