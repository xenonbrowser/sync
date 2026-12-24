import { useTranslation } from "react-i18next";
import { Archive, CalendarClock, HardDrive } from "lucide-react";
import { formatNumber } from "@/i18n/format";
import { formatBytes } from "@/util/format-bytes";
import { Timeline } from "../Timeline";
import { HandoffButton, InventoryView, Row, Rows, Section } from "../ui";
import { VaultGate } from "../VaultGate";

/** The account's restore points. They are encrypted: only installed apps open
 * or restore them, and the timeline shows what the app found in them. */
export default function Backups() {
  const { t } = useTranslation();
  return (
    <InventoryView title={t("hosted.nav.backups")}>
      {(inventory) => (
        <>
          <Section
            title={t("hosted.backups.points")}
            actions={<HandoffButton action="restore" label={t("hosted.handoff.restore")} />}
          >
            <VaultGate>{(snapshot) => <Timeline inventory={inventory} snapshot={snapshot} />}</VaultGate>
          </Section>
          <Section title={t("hosted.backups.keeping")}>
            <Rows label={t("hosted.backups.keeping")}>
              <Row icon={Archive} title={t("hosted.backups.saved")} status={formatNumber(inventory.restorePoints)} />
              <Row
                icon={HardDrive}
                title={t("hosted.backups.storage")}
                status={t("hosted.overview.left", { size: formatBytes(inventory.remainingPointBytes) })}
              />
              <Row
                icon={CalendarClock}
                title={t("hosted.backups.retention")}
                status={t("hosted.backups.retentionValue")}
              />
            </Rows>
          </Section>
        </>
      )}
    </InventoryView>
  );
}
