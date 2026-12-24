import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { FolderLock, LockOpen } from "lucide-react";
import { IconActionButton } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyMedia } from "@/components/ui/empty";
import type { HostedVaultSnapshot } from "./handoff";
import { SiteIcons } from "./SiteIcon";
import { InstallGuideLink } from "./ui";
import { useVaultClient, type HostedVaultStatus } from "./vault";

type Missing = "unavailable" | "unconfigured";
export const isMissing = (status: HostedVaultStatus): status is Missing =>
  status === "unavailable" || status === "unconfigured";

/** What this browser needs before it can unlock the Vault. */
export function MissingClient({ status }: { status: Missing }) {
  const { t } = useTranslation();
  if (status === "unconfigured") return t("hosted.vaultBridge.errors.unconfigured");
  return (
    <>
      {t("hosted.vaultBridge.unavailable")} <InstallGuideLink />
    </>
  );
}

/** What needs the unlocked Vault, or how to unlock it. */
export function VaultGate({ children }: { children: (snapshot: HostedVaultSnapshot) => ReactNode }) {
  const { t } = useTranslation();
  const { status, snapshot, unlock } = useVaultClient();
  if (status === "unlocked" && snapshot)
    return <SiteIcons bookmarks={snapshot.bookmarks}>{children(snapshot)}</SiteIcons>;
  return (
    <Empty>
      <EmptyMedia>
        <FolderLock aria-hidden="true" />
      </EmptyMedia>
      {isMissing(status) ? (
        <EmptyDescription>
          <MissingClient status={status} />
        </EmptyDescription>
      ) : (
        <>
          <EmptyDescription>{t("layout.vaultLocked")}</EmptyDescription>
          <IconActionButton
            label={t("hosted.vaultBridge.unlock")}
            tone="primary"
            className="size-12 rounded-full!"
            disabled={status !== "locked"}
            aria-busy={status !== "locked" || undefined}
            onClick={() => void unlock()}
          >
            <LockOpen aria-hidden="true" />
          </IconActionButton>
        </>
      )}
    </Empty>
  );
}
