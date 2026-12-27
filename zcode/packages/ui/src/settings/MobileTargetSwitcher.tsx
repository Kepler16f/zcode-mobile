import { createContext, useContext, useState, type ReactNode } from "react";
import {
  Check,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Link2,
  Loader2,
  Monitor,
  QrCode,
  RefreshCw,
  Smartphone,
  Trash2,
  Unplug,
} from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { cn } from "@/components/lib/utils.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  useMobileTargetController,
  type MobileRemoteConnectionStatus,
  type MobileRemoteDeviceSummary,
} from "@/settings/mobileTargetController.js";

export const MobileSyncActionsContext = createContext<ReactNode>(null);

function isBusyStatus(status: MobileRemoteConnectionStatus): boolean {
  return (
    status === "connecting" ||
    status === "authenticating" ||
    status === "waiting" ||
    status === "reconnecting"
  );
}

function getStatusVisual(
  device: MobileRemoteDeviceSummary,
  formatMessage: ReturnType<typeof useZCodeIntl>["intl"]["formatMessage"],
): { dotClass: string; label: string } {
  if (device.status === "paired") {
    return {
      dotClass: "bg-emerald-500",
      label: formatMessage({ id: "mobileRemoteControl.status.connected" }),
    };
  }
  if (isBusyStatus(device.status)) {
    return {
      dotClass: "bg-amber-500 animate-pulse",
      label: formatMessage({ id: "mobileRemoteControl.status.connecting" }),
    };
  }
  if (device.status === "error") {
    return {
      dotClass: "bg-destructive",
      label: formatMessage({ id: "mobileRemoteControl.status.disconnected" }),
    };
  }
  if (device.online === true) {
    return {
      dotClass: "bg-emerald-500/70",
      label: formatMessage({ id: "mobileRemoteControl.status.online" }),
    };
  }
  if (device.online === false) {
    return {
      dotClass: "bg-foreground-subtlest",
      label: formatMessage({ id: "mobileRemoteControl.status.offline" }),
    };
  }
  return {
    dotClass: "bg-foreground-subtlest",
    label: formatMessage({ id: "mobileRemoteControl.status.disconnected" }),
  };
}

export function MobileTargetSwitcher({ onLogin }: { onLogin?: () => void }) {
  const syncActions = useContext(MobileSyncActionsContext);
  const { intl } = useZCodeIntl();
  const binding = useMobileTargetController();
  const [expanded, setExpanded] = useState(false);
  const [showUrlInput, setShowUrlInput] = useState(false);
  const [urlValue, setUrlValue] = useState("");
  const [busyAction, setBusyAction] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  if (!binding) return null;
  const { controller, snapshot } = binding;

  const isLocal = snapshot.activeMode === "local";
  const headerTitle = isLocal
    ? intl.formatMessage({ id: "mobileRemoteControl.localDevice" })
    : snapshot.activeDeviceName || "ZCode Desktop";

  const activeBadge = isLocal
    ? intl.formatMessage({ id: "mobileRemoteControl.status.local" })
    : snapshot.activeStatus === "paired"
      ? intl.formatMessage({ id: "mobileRemoteControl.status.connected" })
      : isBusyStatus(snapshot.activeStatus)
        ? intl.formatMessage({ id: "mobileRemoteControl.status.connecting" })
        : intl.formatMessage({ id: "mobileRemoteControl.status.disconnected" });

  const activeDotClass = isLocal
    ? "bg-primary"
    : snapshot.activeStatus === "paired"
      ? "bg-emerald-500"
      : isBusyStatus(snapshot.activeStatus)
        ? "bg-amber-500 animate-pulse"
        : "bg-destructive";

  const handleScan = async () => {
    setActionError(null);
    setBusyAction(true);
    try {
      const res = await controller.scanAndConnect();
      if (res.cancelled) return;
      if (!res.ok) {
        setActionError(res.error ?? intl.formatMessage({ id: "mobileRemoteControl.scanFailed" }));
        return;
      }
      setExpanded(false);
    } finally {
      setBusyAction(false);
    }
  };

  const handlePasteConnect = async () => {
    const trimmed = urlValue.trim();
    if (!trimmed) return;
    setActionError(null);
    setBusyAction(true);
    try {
      const res = await controller.connectByUrl(trimmed);
      if (!res.ok) {
        setActionError(res.error ?? intl.formatMessage({ id: "mobileRemoteControl.invalidUrl" }));
        return;
      }
      setUrlValue("");
      setShowUrlInput(false);
      setExpanded(false);
    } finally {
      setBusyAction(false);
    }
  };

  return (
    <div
      data-testid="mobile-target-switcher"
      data-mobile-target-switcher="true"
      className="mx-2 mt-1 rounded-xl border border-border bg-surface/60 p-1.5"
    >
      <button
        type="button"
        data-testid="mobile-target-switcher-trigger"
        onClick={() => setExpanded((v) => !v)}
        className="flex min-h-10 w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-surface-hover"
      >
        <span className="flex size-7 shrink-0 items-center justify-center rounded-md border border-border bg-background text-foreground">
          {isLocal ? <Smartphone className="size-3.5" /> : <Monitor className="size-3.5" />}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-ui-base font-medium text-foreground">
            {headerTitle}
          </span>
          <span className="flex items-center gap-1.5 text-ui-xs text-foreground-subtle">
            <span className={cn("size-1.5 shrink-0 rounded-full", activeDotClass)} />
            <span className="truncate">{activeBadge}</span>
          </span>
        </span>
        {expanded ? (
          <ChevronUp className="size-4 shrink-0 text-foreground-subtle" />
        ) : (
          <ChevronDown className="size-4 shrink-0 text-foreground-subtle" />
        )}
      </button>

      {expanded ? (
        <div
          data-testid="mobile-target-switcher-list"
          className="mt-1.5 max-h-64 space-y-1 overflow-y-auto border-t border-border/70 pt-1.5"
        >
          <button
            type="button"
            data-testid="mobile-target-option-local"
            onClick={() => {
              controller.selectLocal();
              setExpanded(false);
            }}
            className={cn(
              "flex min-h-10 w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-ui-base transition-colors",
              isLocal ? "bg-selected text-foreground" : "hover:bg-surface-hover text-foreground",
            )}
          >
            <Smartphone className="size-3.5 shrink-0 text-foreground-subtle" />
            <span className="min-w-0 flex-1 truncate">
              {intl.formatMessage({ id: "mobileRemoteControl.localDefault" })}
            </span>
            {isLocal ? <Check className="size-3.5 shrink-0 text-primary" /> : null}
          </button>

          {!isLocal && snapshot.activeStatus === "paired" ? syncActions : null}
          {snapshot.devices.map((device) => {
            const selected = !isLocal && snapshot.activeDeviceKey === device.key;
            const visual = getStatusVisual(device, intl.formatMessage);
            const activeOrConnecting =
              device.status !== "disconnected" && device.status !== "error";

            return (
              <div
                key={device.key}
                data-testid={`mobile-target-option-device-${device.key}`}
                className={cn(
                  "flex items-center gap-1 rounded-lg px-1.5 py-1 transition-colors",
                  selected ? "bg-selected" : "hover:bg-surface-hover",
                )}
              >
                <button
                  type="button"
                  onClick={() => {
                    void controller.connectDevice(device.key);
                    setExpanded(false);
                  }}
                  className="flex min-h-9 min-w-0 flex-1 items-center gap-2 text-left"
                >
                  <Monitor className="size-3.5 shrink-0 text-foreground-subtle" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-ui-base font-medium text-foreground">
                      {device.name}
                    </span>
                    <span className="flex items-center gap-1 text-ui-xs text-foreground-subtle">
                      <span className={cn("size-1.5 shrink-0 rounded-full", visual.dotClass)} />
                      <span className="truncate">{visual.label}</span>
                    </span>
                  </span>
                  {selected ? <Check className="size-3.5 shrink-0 text-primary" /> : null}
                </button>
                {activeOrConnecting ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    title={intl.formatMessage({ id: "mobileRemoteControl.disconnect" })}
                    aria-label={intl.formatMessage({ id: "mobileRemoteControl.disconnect" })}
                    onClick={(event) => {
                      event.stopPropagation();
                      controller.disconnectDevice(device.key);
                    }}
                  >
                    <Unplug className="size-3.5 text-foreground-subtle" />
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  data-testid={`mobile-target-remove-device-${device.key}`}
                  title={intl.formatMessage({ id: "mobileRemoteControl.removeDevice" })}
                  aria-label={intl.formatMessage({ id: "mobileRemoteControl.removeDevice" })}
                  onClick={(event) => {
                    event.stopPropagation();
                    void controller.removeSavedDevice(device.key);
                  }}
                >
                  <Trash2 className="size-3.5 text-foreground-subtle" />
                </Button>
              </div>
            );
          })}

          {snapshot.needsLocalLogin ? (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-background/80 px-2 py-1.5 text-ui-xs text-foreground-subtle">
              <span className="min-w-0 flex-1">
                {intl.formatMessage({ id: "mobileRemoteControl.loginRequiredHint" })}
              </span>
              {onLogin ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setExpanded(false);
                    onLogin();
                  }}
                >
                  {intl.formatMessage({ id: "app.login" })}
                </Button>
              ) : null}
            </div>
          ) : null}

          {actionError ? (
            <p className="rounded-lg bg-destructive/10 px-2 py-1 text-ui-xs text-destructive">
              {actionError}
            </p>
          ) : null}

          {showUrlInput ? (
            <div className="flex items-center gap-1 pt-1">
              <Input
                value={urlValue}
                onChange={(e) => setUrlValue(e.target.value)}
                placeholder="https://zcode.z.ai/remote/v4?..."
                className="h-8 min-w-0 flex-1 text-ui-xs"
              />
              <Button
                type="button"
                size="sm"
                disabled={busyAction || !urlValue.trim()}
                onClick={() => void handlePasteConnect()}
              >
                {intl.formatMessage({ id: "mobileRemoteControl.connect" })}
              </Button>
            </div>
          ) : null}

          <div className="flex items-center gap-1 pt-1">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busyAction}
              onClick={() => void handleScan()}
              data-testid="mobile-target-scan-button"
              className="min-w-0 flex-1 justify-center gap-1.5 text-ui-xs"
            >
              {busyAction ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <QrCode className="size-3.5" />
              )}
              <span className="truncate">
                {intl.formatMessage({ id: "mobileRemoteControl.scanAddDesktop" })}
              </span>
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              disabled={busyAction}
              title={intl.formatMessage({ id: "mobileRemoteControl.pasteLinkLabel" })}
              aria-label={intl.formatMessage({ id: "mobileRemoteControl.pasteLinkLabel" })}
              onClick={() => setShowUrlInput((v) => !v)}
            >
              <Link2 className="size-3.5" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              disabled={snapshot.loadingDevices}
              title={intl.formatMessage({ id: "mobileRemoteControl.refreshDevices" })}
              aria-label={intl.formatMessage({ id: "mobileRemoteControl.refreshDevices" })}
              onClick={() => void controller.refreshAccountDevices()}
            >
              <RefreshCw className={cn("size-3.5", snapshot.loadingDevices && "animate-spin")} />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              title={intl.formatMessage({ id: "mobileRemoteControl.openWebFallback" })}
              aria-label={intl.formatMessage({ id: "mobileRemoteControl.openWebFallback" })}
              onClick={() => void controller.openWebFallback()}
            >
              <ExternalLink className="size-3.5" />
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
