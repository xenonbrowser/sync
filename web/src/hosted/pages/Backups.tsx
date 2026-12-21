import { useTranslation } from "react-i18next";
import { Archive, CalendarClock, HardDrive, ServerCog } from "lucide-react";
import { formatNumber } from "@/i18n/format";
import { formatBytes } from "@/util/format-bytes";
import { HandoffButton, InventoryView, Row, Rows, Section } from "../ui";

/** Restore point metadata. The points are encrypted: only installed apps open or restore them. */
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
            <Rows label={t("hosted.backups.points")}>
              <Row icon={Archive} title={t("hosted.backups.points")} status={formatNumber(inventory.restorePoints)} />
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
          <Section title={t("hosted.backups.operator")}>
            <Rows label={t("hosted.backups.operator")}>
              <Row
                icon={ServerCog}
                title={t("hosted.backups.operatorTitle")}
                status={t("hosted.backups.operatorValue")}
              />
            </Rows>
          </Section>
        </>
      )}
    </InventoryView>
  );
}
