import { useTranslation } from "react-i18next";
import { PageHeader } from "@/components/PageHeader";
import { BookmarkManager } from "../BookmarkManager";
import { PAGE } from "../ui";
import { useHostedVault } from "../vault";
import { VaultGate } from "../VaultGate";

/** Extension-backed Vault. Keys and encryption stay inside the installed
 * Xenon client; this page only renders and edits approved items over the
 * ephemeral tab bridge. */
export default function HostedVault() {
  const { t } = useTranslation();
  const { status } = useHostedVault();
  if (status === "unlocked") return <VaultGate>{(snapshot) => <BookmarkManager snapshot={snapshot} />}</VaultGate>;
  return (
    <div className={PAGE}>
      <PageHeader title={t("hosted.nav.vault")} className="mb-6" />
      <VaultGate>{() => null}</VaultGate>
    </div>
  );
}
