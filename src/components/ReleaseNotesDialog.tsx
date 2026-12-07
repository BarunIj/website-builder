import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ExternalLink } from "lucide-react";

import { useAppVersion } from "@/hooks/useAppVersion";
import { useSettings } from "@/hooks/useSettings";
import { getRendererStandaloneConfig } from "@/lib/renderer_standalone_config";
import { ipc } from "@/ipc/types";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

// Track whether we've already checked release notes this session.
let hasCheckedReleaseNotes = false;

export function ReleaseNotesDialog() {
  const { t } = useTranslation("home");
  const appVersion = useAppVersion();
  const { settings, updateSettings } = useSettings();
  const [releaseNotesOpen, setReleaseNotesOpen] = useState(false);
  const [releaseUrl, setReleaseUrl] = useState("");

  useEffect(() => {
    const checkReleaseNotes = async () => {
      if (
        !getRendererStandaloneConfig().releaseChecksEnabled ||
        hasCheckedReleaseNotes ||
        !appVersion ||
        !settings ||
        settings.lastShownReleaseNotesVersion === appVersion
      ) {
        return;
      }
      hasCheckedReleaseNotes = true;

      const shouldShowReleaseNotes = !!settings.lastShownReleaseNotesVersion;

      // It feels spammy to show release notes if it's the user's very first time.
      if (!shouldShowReleaseNotes) {
        await updateSettings({
          lastShownReleaseNotesVersion: appVersion,
        });
        return;
      }

      try {
        const result = await ipc.system.doesReleaseNoteExist({
          version: appVersion,
        });

        if (result.exists && result.url) {
          setReleaseUrl(result.url);
          setReleaseNotesOpen(true);
          await updateSettings({
            lastShownReleaseNotesVersion: appVersion,
          });
        }
      } catch (err) {
        console.warn(
          "Unable to check if release note exists for: " + appVersion,
          err,
        );
      }
    };
    checkReleaseNotes();
  }, [appVersion, settings, updateSettings]);

  return (
    <Dialog open={releaseNotesOpen} onOpenChange={setReleaseNotesOpen}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("whatsNew", { version: appVersion })}</DialogTitle>
        </DialogHeader>
        <Button onClick={() => void ipc.system.openExternalUrl(releaseUrl)}>
          <ExternalLink aria-hidden />
          {t("releaseNotesTitle", { version: appVersion })}
        </Button>
      </DialogContent>
    </Dialog>
  );
}
