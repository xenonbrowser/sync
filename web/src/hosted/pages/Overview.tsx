import { useDeferredValue, useEffect, useMemo, useReducer, useState } from "react";
import { useTranslation } from "react-i18next";
import { Archive, ArrowRight, Bookmark, KeyRound, LockOpen, LogIn, X } from "lucide-react";
import { IconActionButton } from "@/components/ui/button";
import { SearchInput } from "@/components/ui/input";
import { VaultBookmarksPanel } from "@/components/VaultViews";
import { formatNumber, timeAgo } from "@/i18n/format";
import { searchTerms } from "@/vault/view";
import type { Inventory } from "../api";
import { Orbit } from "../Orbit";
import { useHostedSession, useSignInMethods } from "../session";
import { EmailCodeForm, HandoffButton, InventoryView, LinkIconButton, Row, Rows, Section } from "../ui";
import { useHostedVault, useVaultClient } from "../vault";
import { isMissing, MissingClient } from "../VaultGate";

/** Every change leaves the others behind for a moment. Only one that lasts is worth saying. */
const BEHIND_MS = 3000;
const CLOCK_MS = 30_000;

const ago = (time: number) => timeAgo(new Date(time).toISOString());

function AttachEmail() {
  const { t } = useTranslation();
  const { requestAttachCode, attachEmail, skipEmail } = useHostedSession();
  return (
    <Section
      title={t("hosted.overview.addEmail")}
      actions={
        <IconActionButton label={t("hosted.overview.skipEmail")} tone="ghost" tooltipAlign="end" onClick={skipEmail}>
          <X aria-hidden="true" />
        </IconActionButton>
      }
    >
      <EmailCodeForm
        idPrefix="attach"
        requestLabel={t("hosted.email.send")}
        request={requestAttachCode}
        verify={attachEmail}
      />
    </Section>
  );
}

/** Whether a connected device has been behind for a while. */
function useSyncing({ activity }: Inventory): boolean {
  const behind = activity.some((device) => device.online && device.sync === "behind");
  const [lasting, setLasting] = useState(false);
  useEffect(() => {
    if (!behind) return;
    const timer = setTimeout(() => setLasting(true), BEHIND_MS);
    return () => {
      clearTimeout(timer);
      setLasting(false);
    };
  }, [behind]);
  return lasting;
}

function stateOf({ vault, activity }: Inventory, syncing: boolean) {
  if (vault === "erasing" || vault === "empty") return vault;
  // Keys exist but no device holds them: only the recovery kit can bring them back.
  if (activity.length === 0) return "lost";
  if (vault === "rotate") return vault;
  const on = activity.filter((device) => device.sync !== "off");
  if (on.length === 0) return "off";
  if (on.length === 1) return "alone";
  if (syncing) return "syncing";
  if (on.length < activity.length) return "some";
  return activity.some((device) => device.sync === "behind" && !device.online) ? "partly" : "synced";
}

/** What the state asks for. Everything else has nothing to do or say. */
const ASKS = {
  empty: { action: "setup", label: "setup", meta: null },
  lost: { action: "recover", label: "recover", meta: "hosted.overview.lostMeta" },
  rotate: { action: "setup", label: "setup", meta: "hosted.vault.rotateMeta" },
  off: { action: "setup", label: "turnOn", meta: null },
} as const;

function Hero({ inventory }: { inventory: Inventory }) {
  const { t } = useTranslation();
  const { deviceNames } = useHostedVault();
  const syncing = useSyncing(inventory);
  const state = stateOf(inventory, syncing);
  const ask = state in ASKS ? ASKS[state as keyof typeof ASKS] : null;
  // With no device yet, its button takes the first place around the account.
  const first = inventory.devices === 0;
  const sentAt = Math.max(0, ...inventory.activity.map((device) => device.sentAt ?? 0));
  const meta = ask
    ? ask.meta && t(ask.meta)
    : state === "erasing"
      ? t("hosted.vault.erasingMeta")
      : sentAt > 0 && t("hosted.overview.lastChange", { time: ago(sentAt) });
  return (
    <section aria-labelledby="sync-state" className="mb-8">
      <div className="flex flex-col items-center gap-2 text-center">
        <h2 id="sync-state" className="xn-page-title m-0 text-2xl text-balance sm:text-4xl">
          {t(`hosted.overview.state.${state}`)}
        </h2>
        {/* Keeps its line while there is nothing to say, so the page stays put. */}
        <p className="m-0 min-h-5 text-sm text-xn-text-secondary">{meta}</p>
        {ask && !first && <HandoffButton action={ask.action} tone="primary" label={t(`hosted.handoff.${ask.label}`)} />}
      </div>
      <Orbit
        inventory={inventory}
        names={deviceNames}
        syncing={syncing}
        add={
          first
            ? ask && (
                <HandoffButton
                  action={ask.action}
                  tone="primary"
                  label={t(`hosted.handoff.${ask.label}`)}
                  className="size-12 rounded-full!"
                />
              )
            : inventory.vault === "ready" &&
              inventory.devices < inventory.deviceLimit && (
                <HandoffButton
                  action="pair"
                  label={t("hosted.handoff.pair")}
                  className="size-12 rounded-full! border-dashed"
                />
              )
        }
      />
    </section>
  );
}

/** What could lose the account, shown only while it can. */
function Risks({ inventory, addingEmail }: { inventory: Inventory; addingEmail: boolean }) {
  const { t } = useTranslation();
  const kit = inventory.kit === "unconfirmed" && inventory.devices > 0;
  const ways = inventory.passkeys.length + inventory.providers.length + (inventory.email ? 1 : 0);
  const oneWay = ways < 2 && !addingEmail;
  if (!kit && !oneWay) return null;
  return (
    <div className="mb-6">
      <Rows label={t("hosted.overview.risks")}>
        {kit && (
          <Row
            icon={KeyRound}
            title={t("hosted.overview.kitRisk")}
            meta={t("hosted.overview.kitRiskMeta")}
            actions={<HandoffButton action="setup" label={t("hosted.handoff.confirmKit")} />}
          />
        )}
        {oneWay && (
          <Row
            icon={LogIn}
            title={t("hosted.overview.oneWay")}
            meta={t("hosted.overview.oneWayMeta")}
            actions={
              <LinkIconButton to="/security" label={t("hosted.overview.openSecurity")}>
                <ArrowRight aria-hidden="true" className="rtl:rotate-180" />
              </LinkIconButton>
            }
          />
        )}
      </Rows>
    </div>
  );
}

/** The synced bookmarks: how many, and a search once this browser unlocked them. */
function Bookmarks({ inventory }: { inventory: Inventory }) {
  const { t } = useTranslation();
  const { status, snapshot, unlock } = useVaultClient();
  const [query, setQuery] = useState("");
  const deferred = useDeferredValue(query);
  const terms = useMemo(() => searchTerms(deferred), [deferred]);
  const { lastPoint } = inventory;
  const count = snapshot?.bookmarks.length ?? lastPoint?.bookmarkCount;
  return (
    <>
      {snapshot && (
        <SearchInput
          aria-label={t("hosted.overview.search")}
          placeholder={t("hosted.overview.search")}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onClear={() => setQuery("")}
          className="mb-4"
        />
      )}
      {snapshot && terms.length > 0 ? (
        <VaultBookmarksPanel data={snapshot} terms={terms} />
      ) : (
        <Rows label={t("hosted.overview.saved")}>
          <Row
            icon={Bookmark}
            title={t("vault.tabBookmarks")}
            meta={isMissing(status) ? <MissingClient status={status} /> : undefined}
            status={count === undefined ? undefined : <span className="tabular-nums">{formatNumber(count)}</span>}
            actions={
              snapshot ? (
                <LinkIconButton to="/vault" label={t("hosted.overview.openVault")}>
                  <ArrowRight aria-hidden="true" className="rtl:rotate-180" />
                </LinkIconButton>
              ) : (
                !isMissing(status) && (
                  <IconActionButton
                    label={t("hosted.vaultBridge.unlock")}
                    size="icon-sm"
                    tooltipAlign="end"
                    disabled={status !== "locked"}
                    aria-busy={status !== "locked" || undefined}
                    onClick={() => void unlock()}
                  >
                    <LockOpen aria-hidden="true" />
                  </IconActionButton>
                )
              )
            }
          />
          <Row
            icon={Archive}
            title={t("hosted.overview.lastPoint")}
            status={lastPoint ? ago(lastPoint.createdAt) : t("common.never")}
            actions={
              <LinkIconButton to="/backups" label={t("hosted.overview.openBackups")}>
                <ArrowRight aria-hidden="true" className="rtl:rotate-180" />
              </LinkIconButton>
            }
          />
        </Rows>
      )}
    </>
  );
}

export default function Overview() {
  const { t } = useTranslation();
  const { emailPending } = useHostedSession();
  const { email } = useSignInMethods();
  // Right after signing up, the page itself asks for an address.
  const addsEmail = (inventory: Inventory) => email && emailPending && !inventory.email;
  // "2 minutes ago" goes on counting while nothing else changes.
  const [, tick] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    const timer = setInterval(tick, CLOCK_MS);
    return () => clearInterval(timer);
  }, []);
  return (
    <InventoryView title={t("hosted.nav.overview")} hideTitle>
      {(inventory) => (
        <>
          <Hero inventory={inventory} />
          {addsEmail(inventory) && <AttachEmail />}
          <Risks inventory={inventory} addingEmail={addsEmail(inventory)} />
          {inventory.devices > 0 && <Bookmarks inventory={inventory} />}
        </>
      )}
    </InventoryView>
  );
}
