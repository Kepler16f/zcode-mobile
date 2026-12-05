import { useCallback } from "react";
import { AlertTriangleIcon, RefreshCw, Smartphone } from "lucide-react";
import { TID_V4_RETRY_SUBSCRIBE } from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { useFeedbackStore } from "@/feedback/feedbackStore.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { buildErrorFeedbackDescription } from "@/lib/errorFeedbackDraft.js";
import { useMobileTargetController } from "@/settings/mobileTargetController.js";

interface SessionSubscriptionErrorPanelProps {
  error: string;
  sessionId: string;
  workspacePath: string;
  onReconnect: () => void;
}

export function SessionSubscriptionErrorPanel({
  error,
  sessionId,
  workspacePath,
  onReconnect,
}: SessionSubscriptionErrorPanelProps) {
  const { intl, locale } = useZCodeIntl();
  const mobileTarget = useMobileTargetController();
  const isRemoteMode = mobileTarget?.snapshot.activeMode === "remote";
  const openFeedbackSubmit = useFeedbackStore((state) => state.openSubmit);
  const handleOpenFeedback = useCallback(async () => {
    openFeedbackSubmit({
      title: error.slice(0, 80),
      type: "bug",
      module: "Agent任务执行失败",
      severity: "P2-中",
      includeLogs: false,
      description: buildErrorFeedbackDescription({
        message: error,
        contextLines: [
          intl.formatMessage({ id: "feedback.submit.template.section.taskInfo" }),
          intl.formatMessage({ id: "feedback.submit.template.section.taskId" }, { id: sessionId }),
          intl.formatMessage(
            { id: "feedback.submit.template.section.taskWorkspace" },
            { path: workspacePath },
          ),
        ],
        formatMessage: (id: string, values?: Record<string, string>) =>
          intl.formatMessage({ id }, values),
      }),
      screenshots: [],
    });
    toast(intl.formatMessage({ id: "chat.error.feedbackOpened" }));
  }, [error, intl, openFeedbackSubmit, sessionId, workspacePath]);

  const switchLocalLabel = locale === "zh-CN" ? "切回本机" : "Switch to Local";
  const retryDeviceLabel = locale === "zh-CN" ? "重连桌面" : "Reconnect Desktop";

  return (
    <div
      role="alert"
      data-testid="session-subscription-error-panel"
      className="flex flex-1 min-h-0 w-full items-center justify-center overflow-y-auto px-4 py-6 text-ui-base"
    >
      <div className="w-full max-w-md rounded-2xl border border-destructive/30 bg-card p-5 shadow-sm">
        <div className="flex items-center gap-2.5">
          <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-destructive/10 text-destructive">
            <AlertTriangleIcon className="size-4" aria-hidden="true" />
          </div>
          <h2 className="min-w-0 flex-1 text-ui-base font-medium text-foreground">
            {intl.formatMessage({ id: "chat.error.connectionLost" })}
          </h2>
        </div>
        <div className="mt-3 max-h-40 overflow-auto rounded-xl border border-border bg-background px-3 py-2 font-mono text-ui-sm leading-5 break-words text-destructive">
          {error}
        </div>
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" data-testid={TID_V4_RETRY_SUBSCRIBE} onClick={onReconnect}>
            <RefreshCw className="size-3.5" aria-hidden="true" />
            {intl.formatMessage({ id: "workspaceSidebar.reconnect" })}
          </Button>
          {isRemoteMode && mobileTarget ? (
            <>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void mobileTarget.controller.retryActiveConnection()}
              >
                {retryDeviceLabel}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="session-error-switch-local"
                onClick={() => mobileTarget.controller.selectLocal()}
              >
                <Smartphone className="size-3.5" aria-hidden="true" />
                {switchLocalLabel}
              </Button>
            </>
          ) : null}
          <Button type="button" size="sm" variant="ghost" onClick={handleOpenFeedback}>
            {intl.formatMessage({ id: "chat.error.feedback" })}
          </Button>
        </div>
      </div>
    </div>
  );
}
