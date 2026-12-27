import { useEffect, useState } from "react";
import type { IServiceAccessor } from "@zcode/services";
import { Button } from "@/components/ui/button.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { RemotePluginSyncDialog } from "@/settings/RemotePluginSyncDialog.js";
import { RemoteSkillSyncDialog } from "@/settings/RemoteSkillSyncDialog.js";

type SyncServices = Pick<IServiceAccessor, "skillSyncService" | "pluginSyncService">;

export function MobileSyncActions({ local, remote, deviceName, workspacePath }: {
  local: SyncServices;
  remote: SyncServices;
  deviceName: string;
  workspacePath: string;
}) {
  const { intl } = useZCodeIntl();
  const [skills, setSkills] = useState(false);
  const [plugins, setPlugins] = useState(false);
  const [dialog, setDialog] = useState<"skills" | "plugins" | null>(null);

  useEffect(() => {
    // 仅在展开设备列表时查询已配对桌面的能力。老桥的未注册通道可能返回空值。
    let active = true;
    void remote.skillSyncService.listRemoteUserSkillStatuses({ directoryNames: [] })
      .then(result => { if (active) setSkills(Array.isArray(result?.statuses)); })
      .catch(() => {});
    void remote.pluginSyncService.listRemoteUserPluginStatuses({ plugins: [] })
      .then(result => { if (active) setPlugins(Array.isArray(result?.statuses)); })
      .catch(() => {});
    return () => { active = false; };
  }, [remote]);

  if (!skills && !plugins) return null;
  const common = {
    open: true,
    onOpenChange: (open: boolean) => { if (!open) setDialog(null); },
    remoteTarget: deviceName,
    workspacePath,
    onSynced: () => {},
  };
  return (
    <div className="flex flex-wrap gap-1">
      {skills && (
        <Button type="button" variant="outline" data-testid="mobile-sync-skills" onClick={() => setDialog("skills")}>
          {intl.formatMessage({ id: "settings.skills.remoteSync.open" })}
        </Button>
      )}
      {plugins && (
        <Button type="button" variant="outline" data-testid="mobile-sync-plugins" onClick={() => setDialog("plugins")}>
          {intl.formatMessage({ id: "settings.plugins.remoteSync.open" })}
        </Button>
      )}
      {dialog === "skills" && (
        <RemoteSkillSyncDialog {...common}
          localSkillSyncService={local.skillSyncService}
          remoteSkillSyncService={remote.skillSyncService}
        />
      )}
      {dialog === "plugins" && (
        <RemotePluginSyncDialog {...common}
          localPluginSyncService={local.pluginSyncService}
          remotePluginSyncService={remote.pluginSyncService}
        />
      )}
    </div>
  );
}
