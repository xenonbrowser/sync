import { useTranslation } from "react-i18next";
import {
  Archive,
  Building2,
  Clock,
  Download,
  Fingerprint,
  Image,
  KeyRound,
  Laptop,
  Link2,
  Lock,
  Mail,
  UserRound,
} from "lucide-react";
import { formatNumber } from "@/i18n/format";
import { IconActionButton } from "@/components/ui/button";
import { formatBytes } from "@/util/format-bytes";
import type { Inventory } from "../api";
import type { AccountProfile } from "../live";
import { pictureUrl } from "../picture";
import { useHostedSession } from "../session";
import { InventoryView, Row, Rows, Section } from "../ui";

/** Saves the inventory the service just reported. Encrypted records and files
 * export from an installed app, which can decrypt them. */
function download(inventory: Inventory, { name, image }: AccountProfile) {
  const body = JSON.stringify(
    { exportedAt: new Date().toISOString(), inventory, name, picture: image && pictureUrl(image) },
    null,
    2,
  );
  const url = URL.createObjectURL(new Blob([body], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "xenon-account-inventory.json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const PROVIDERS = ["convex", "resend", "vercel", "posthog"] as const;

/** Account inventory and sub-processors. */
export default function Privacy() {
  const { t } = useTranslation();
  const { profile } = useHostedSession().account;
  return (
    <InventoryView title={t("hosted.privacy.title")}>
      {(inventory) => (
        <>
          <Section
            title={t("hosted.privacy.known")}
            actions={
              <IconActionButton
                label={t("hosted.privacy.export")}
                tooltipAlign="end"
                onClick={() => download(inventory, profile)}
              >
                <Download aria-hidden="true" />
              </IconActionButton>
            }
          >
            <Rows label={t("hosted.privacy.known")}>
              <Row
                icon={Fingerprint}
                title={t("hosted.privacy.accountId")}
                meta={
                  <span dir="ltr" className="block font-mono break-all">
                    {inventory.accountId}
                  </span>
                }
              />
              <Row
                icon={KeyRound}
                title={t("hosted.security.passkeys")}
                status={formatNumber(inventory.passkeys.length)}
              />
              <Row
                icon={Link2}
                title={t("hosted.security.social")}
                status={
                  inventory.providers.length > 0
                    ? inventory.providers.map((p) => t(`hosted.providers.${p}`)).join(", ")
                    : t("hosted.email.none")
                }
              />
              <Row
                icon={Mail}
                title={t("hosted.overview.email")}
                status={t(inventory.email ? "hosted.privacy.emailKept" : "hosted.email.none")}
              />
              <Row icon={UserRound} title={t("hosted.account.name")} status={profile.name ?? t("hosted.email.none")} />
              <Row
                icon={Image}
                title={t("hosted.picture.title")}
                status={t(profile.image ? "hosted.picture.set" : "hosted.email.none")}
              />
              <Row icon={Clock} title={t("hosted.privacy.sessions")} status={t("hosted.privacy.sessionsValue")} />
              <Row
                icon={Laptop}
                title={t("hosted.overview.devices")}
                meta={t("hosted.privacy.devicesMeta")}
                status={formatNumber(inventory.devices)}
              />
              <Row
                icon={Lock}
                title={t("hosted.privacy.content")}
                status={t("hosted.overview.left", { size: formatBytes(inventory.remainingBytes) })}
              />
              <Row
                icon={Archive}
                title={t("hosted.overview.restorePoints")}
                status={formatNumber(inventory.restorePoints)}
              />
            </Rows>
          </Section>
          <Section title={t("hosted.privacy.providers")}>
            <Rows label={t("hosted.privacy.providers")}>
              {PROVIDERS.map((name) => (
                <Row
                  key={name}
                  icon={Building2}
                  title={t(`hosted.privacy.provider.${name}`)}
                  meta={t(`hosted.privacy.provider.${name}Meta`)}
                />
              ))}
            </Rows>
          </Section>
        </>
      )}
    </InventoryView>
  );
}
