import { useState, type ComponentType } from "react";
import { useTranslation } from "react-i18next";
import { Clock, KeyRound, Link2, Mail, MailX, Plus, ShieldAlert, Trash2, Unlink } from "lucide-react";
import { toast } from "sonner";
import ConfirmDialog from "@/components/ConfirmDialog";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { IconActionButton } from "@/components/ui/button";
import { errorText } from "@/i18n/errors";
import { formatDate, formatDateTime, formatNumber } from "@/i18n/format";
import { OAUTH_PROVIDERS, type Inventory, type OAuthProvider } from "../api";
import { ProviderIcon } from "../ProviderIcon";
import { useHostedSession, useSignInMethods } from "../session";
import { EmailCodeForm, HandoffButton, InventoryView, Row, Rows, Section } from "../ui";

type Pending =
  | { kind: "passkey"; id: string; alias: string }
  | { kind: "provider"; provider: OAuthProvider; name: string }
  | { kind: "email" };

const PROVIDER_ICONS: Record<OAuthProvider, ComponentType<{ className?: string }>> = {
  apple: ({ className }) => <ProviderIcon provider="apple" className={className} />,
  google: ({ className }) => <ProviderIcon provider="google" className={className} />,
  github: ({ className }) => <ProviderIcon provider="github" className={className} />,
};

function Passkeys({
  inventory,
  only,
  onRemove,
}: {
  inventory: Inventory;
  only: boolean;
  onRemove: (target: Pending) => void;
}) {
  const { t } = useTranslation();
  const { addPasskey } = useHostedSession();
  const [busy, setBusy] = useState(false);
  return (
    <Section
      title={t("hosted.security.passkeys")}
      actions={
        <IconActionButton
          label={t("hosted.security.addPasskey")}
          tooltipAlign="end"
          disabled={busy}
          aria-busy={busy || undefined}
          onClick={() => {
            setBusy(true);
            void addPasskey()
              .then(() => toast.success(t("hosted.security.passkeyAdded")))
              .catch((err: unknown) => toast.error(errorText(err)))
              .finally(() => setBusy(false));
          }}
        >
          <Plus aria-hidden="true" />
        </IconActionButton>
      }
    >
      <Rows label={t("hosted.security.passkeys")}>
        {inventory.passkeys.length === 0 ? (
          <Row icon={KeyRound} title={t("hosted.security.noPasskeys")} />
        ) : (
          inventory.passkeys.map((passkey, index) => {
            const alias = t("hosted.security.passkeyAlias", { number: formatNumber(index + 1) });
            return (
              <Row
                key={passkey.id}
                icon={KeyRound}
                title={alias}
                meta={
                  only
                    ? t("hosted.security.onlyMethod")
                    : t("hosted.security.passkeyAddedOn", { date: formatDate(new Date(passkey.createdAt)) })
                }
                actions={
                  !only && (
                    <IconActionButton
                      label={t("hosted.security.removePasskey", { alias })}
                      tone="danger"
                      size="icon-sm"
                      tooltipAlign="end"
                      onClick={() => onRemove({ kind: "passkey", id: passkey.id, alias })}
                    >
                      <Trash2 aria-hidden="true" />
                    </IconActionButton>
                  )
                }
              />
            );
          })
        )}
      </Rows>
    </Section>
  );
}

function ConnectedAccounts({
  inventory,
  only,
  onRemove,
}: {
  inventory: Inventory;
  only: boolean;
  onRemove: (target: Pending) => void;
}) {
  const { t } = useTranslation();
  const { linkProvider } = useHostedSession();
  const [busyProvider, setBusyProvider] = useState<OAuthProvider | null>(null);
  const configured = useSignInMethods().providers;
  // A linked provider the service no longer offers stays listed, so it can be disconnected.
  const providers = OAUTH_PROVIDERS.filter((p) => configured.includes(p) || inventory.providers.includes(p));
  if (providers.length === 0) return null;
  return (
    <Section title={t("hosted.security.social")}>
      <Rows label={t("hosted.security.social")}>
        {providers.map((provider) => {
          const linked = inventory.providers.includes(provider);
          const name = t(`hosted.providers.${provider}`);
          return (
            <Row
              key={provider}
              icon={PROVIDER_ICONS[provider]}
              title={name}
              status={
                <Badge tone={linked ? "success" : "neutral"}>
                  {t(linked ? "hosted.security.connected" : "hosted.security.notConnected")}
                </Badge>
              }
              meta={linked && only ? t("hosted.security.onlyMethod") : undefined}
              actions={
                linked ? (
                  !only && (
                    <IconActionButton
                      label={t("hosted.security.disconnectProvider", { provider: name })}
                      tone="danger"
                      size="icon-sm"
                      tooltipAlign="end"
                      onClick={() => onRemove({ kind: "provider", provider, name })}
                    >
                      <Unlink aria-hidden="true" />
                    </IconActionButton>
                  )
                ) : (
                  <IconActionButton
                    label={t("hosted.security.connectProvider", { provider: name })}
                    size="icon-sm"
                    tooltipAlign="end"
                    disabled={busyProvider !== null}
                    aria-busy={busyProvider === provider || undefined}
                    onClick={() => {
                      setBusyProvider(provider);
                      void linkProvider(provider)
                        .then(() => toast.success(t("hosted.security.providerConnected", { provider: name })))
                        .catch((err: unknown) => toast.error(errorText(err)))
                        .finally(() => setBusyProvider(null));
                    }}
                  >
                    <Link2 aria-hidden="true" />
                  </IconActionButton>
                )
              }
            />
          );
        })}
      </Rows>
    </Section>
  );
}

function Email({ inventory, onRemove }: { inventory: Inventory; onRemove: (target: Pending) => void }) {
  const { t } = useTranslation();
  const { requestAttachCode, attachEmail } = useHostedSession();
  const [editing, setEditing] = useState(false);
  const available = useSignInMethods().email;
  if (!available && !inventory.email) return null;
  return (
    <Section title={t("hosted.security.email")}>
      <Rows label={t("hosted.security.email")}>
        <Row
          icon={Mail}
          title={t("hosted.security.emailAddress")}
          status={
            <Badge tone={inventory.email ? "success" : "neutral"}>
              {t(inventory.email ? "hosted.email.attached" : "hosted.email.none")}
            </Badge>
          }
          actions={
            <>
              {available && (
                <IconActionButton
                  label={t(inventory.email ? "hosted.security.changeEmail" : "hosted.security.addEmail")}
                  size="icon-sm"
                  tooltipAlign="end"
                  onClick={() => setEditing(true)}
                >
                  <Mail aria-hidden="true" />
                </IconActionButton>
              )}
              {inventory.email && (
                <IconActionButton
                  label={t("hosted.security.removeEmail")}
                  tone="danger"
                  size="icon-sm"
                  tooltipAlign="end"
                  onClick={() => onRemove({ kind: "email" })}
                >
                  <MailX aria-hidden="true" />
                </IconActionButton>
              )}
            </>
          }
        />
      </Rows>
      <Dialog open={editing} onOpenChange={setEditing}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t(inventory.email ? "hosted.security.changeEmail" : "hosted.security.addEmail")}</DialogTitle>
          </DialogHeader>
          <EmailCodeForm
            className="w-full"
            idPrefix="security-email"
            focusOnOpen
            requestLabel={t("hosted.email.send")}
            request={requestAttachCode}
            verify={async (challenge, code) => {
              await attachEmail(challenge, code);
              setEditing(false);
              toast.success(t("hosted.security.emailSaved"));
            }}
          />
        </DialogContent>
      </Dialog>
    </Section>
  );
}

export default function Security() {
  const { t } = useTranslation();
  const { session, sensitive, unlinkProvider } = useHostedSession();
  const [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState(false);

  async function confirmRemoval() {
    if (!pending) return;
    setBusy(true);
    try {
      if (pending.kind === "passkey") {
        await sensitive("passkeys/remove", { passkeyId: pending.id });
        toast.success(t("hosted.security.passkeyRemoved"));
      } else if (pending.kind === "provider") {
        await unlinkProvider(pending.provider);
        toast.success(t("hosted.security.providerDisconnected", { provider: pending.name }));
      } else {
        await sensitive("email/remove");
        toast.success(t("hosted.security.emailRemoved"));
      }
      setPending(null);
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  const dialogTitle =
    pending?.kind === "passkey"
      ? t("hosted.security.removePasskeyTitle", { alias: pending.alias })
      : pending?.kind === "provider"
        ? t("hosted.security.disconnectProviderTitle", { provider: pending.name })
        : t("hosted.security.removeEmailTitle");
  const dialogMessage =
    pending?.kind === "passkey"
      ? t("hosted.security.removePasskeyMessage")
      : pending?.kind === "provider"
        ? t("hosted.security.disconnectProviderMessage", { provider: pending.name })
        : t("hosted.security.removeEmailMessage");

  return (
    <>
      <InventoryView title={t("hosted.nav.security")}>
        {(inventory) => {
          const only = inventory.passkeys.length + inventory.providers.length <= 1;
          return (
            <>
              <Passkeys inventory={inventory} only={only} onRemove={setPending} />
              <ConnectedAccounts inventory={inventory} only={only} onRemove={setPending} />
              <Email inventory={inventory} onRemove={setPending} />
              <Section title={t("hosted.security.session")}>
                <Rows label={t("hosted.security.session")}>
                  <Row
                    icon={Clock}
                    title={t(`hosted.security.sessionMethod.${session?.method ?? "passkey"}`)}
                    meta={t("hosted.security.sessionEnds", {
                      time: session ? formatDateTime(new Date(session.expiresAt)) : "",
                    })}
                  />
                </Rows>
              </Section>
              <Section title={t("hosted.recovery.heading")}>
                <Rows label={t("hosted.recovery.heading")}>
                  <Row
                    icon={ShieldAlert}
                    title={t("hosted.recovery.kit")}
                    actions={<HandoffButton action="recover" label={t("hosted.handoff.recover")} />}
                  />
                </Rows>
              </Section>
            </>
          );
        }}
      </InventoryView>
      <ConfirmDialog
        open={!!pending}
        title={dialogTitle}
        message={dialogMessage}
        confirmLabel={t("hosted.security.removeConfirm")}
        busy={busy}
        onConfirm={() => void confirmRemoval()}
        onCancel={() => setPending(null)}
      />
    </>
  );
}
