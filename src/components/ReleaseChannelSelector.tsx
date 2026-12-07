import { useSettings } from "@/hooks/useSettings";

import { SettingField } from "@/components/settings/SettingField";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { toast } from "sonner";
import { ipc } from "@/ipc/types";
import type { ReleaseChannel } from "@/lib/schemas";
import { useTranslation } from "react-i18next";
import { REPOSITORY_URL } from "@/shared/standalone_config";

export function ReleaseChannelSelector() {
  const { settings, updateSettings } = useSettings();
  const { t } = useTranslation("settings");

  if (!settings) {
    return null;
  }

  const handleReleaseChannelChange = (value: ReleaseChannel) => {
    updateSettings({ releaseChannel: value });
    if (value === "stable") {
      toast("Using Stable release channel", {
        description:
          "You'll stay on your current version until a newer stable release is available, or you can manually downgrade now.",
        action: {
          label: "Download Stable",
          onClick: () => {
            ipc.system.openExternalUrl(REPOSITORY_URL + "/releases");
          },
        },
      });
    } else {
      toast("Using Beta release channel", {
        description:
          "Beta builds are available from the Website Builder releases page.",
        action: {
          label: "View Releases",
          onClick: () => {
            ipc.system.openExternalUrl(REPOSITORY_URL + "/releases");
          },
        },
      });
    }
  };

  return (
    <SettingField
      htmlFor="release-channel"
      label={t("general.releaseChannel")}
      description={t("general.releaseChannelDescription")}
    >
      <Select
        value={settings.releaseChannel}
        onValueChange={(v) => v && handleReleaseChannelChange(v)}
      >
        <SelectTrigger
          className="w-full sm:w-[240px]"
          id="release-channel"
          aria-describedby="release-channel-description"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="stable">{t("general.stable")}</SelectItem>
          <SelectItem value="beta">{t("general.beta")}</SelectItem>
        </SelectContent>
      </Select>
    </SettingField>
  );
}
