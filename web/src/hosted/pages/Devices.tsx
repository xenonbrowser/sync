import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Ban, Laptop, Pencil } from "lucide-react";
import { toast } from "sonner";
import ConfirmDialog from "@/components/ConfirmDialog";
import { Alert } from "@/components/ui/alert";
import { Button, IconActionButton } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Empty, EmptyDescription, EmptyMedia } from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { errorText } from "@/i18n/errors";
import { formatNumber } from "@/i18n/format";
import { useHostedSession } from "../session";
import { HandoffButton, InventoryView, Row, Rows, Section } from "../ui";
import { useHostedVault } from "../vault";

/** Enrolled devices under generic aliases: their names are encrypted and only
 * installed apps can read them. */
export default function Devices() {
  const { t } = useTranslation();
  const { sensitive } = useHostedSession();
  const { status: vaultStatus, capabilities, deviceNames, mutate, unlock } = useHostedVault();
  const [target, setTarget] = useState<{ deviceId: string; alias: string } | null>(null);
  const [renaming, setRenaming] = useState<{ deviceId: string; name: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const locked = vaultStatus !== "unlocked";
  const renames = (can: typeof capabilities) => can.includes("devices") && can.includes("edit");

  /** The names are encrypted, so a locked Vault is unlocked first. */
  async function startRename(deviceId: string, alias: string) {
    if (!locked) return setRenaming({ deviceId, name: alias });
    const opened = await unlock();
    if (!opened) return;
    if (!renames(opened.capabilities)) return void toast.error(t("hosted.vaultBridge.errors.unsupported"));
    const name = opened.snapshot.devices.find(({ id }) => id === deviceId)?.name;
    setRenaming({ deviceId, name: name || alias });
  }

  async function saveRename(e: React.FormEvent) {
    e.preventDefault();
    if (!renaming) return;
    const name = renaming.name.trim();
    if (!name) return;
    setBusy(true);
    try {
      await mutate({ op: "device.rename", deviceId: renaming.deviceId, name });
      toast.success(t("hosted.devices.renamed"));
      setRenaming(null);
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function revoke() {
    if (!target) return;
    setBusy(true);
    try {
      await sensitive("devices/revoke", { deviceId: target.deviceId });
      toast.success(t("hosted.devices.revoked", { alias: target.alias }));
      setTarget(null);
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <InventoryView title={t("hosted.nav.devices")}>
        {(inventory) => (
          <Section
            title={t("hosted.devices.heading", {
              n: formatNumber(inventory.devices),
              limit: formatNumber(inventory.deviceLimit),
            })}
            actions={
              inventory.vault !== "erasing" && (
                <HandoffButton
                  action={inventory.vault === "empty" ? "setup" : "pair"}
                  label={t(inventory.vault === "empty" ? "hosted.handoff.setup" : "hosted.handoff.pair")}
                />
              )
            }
          >
            {inventory.enrolled.length === 0 ? (
              <Empty>
                <EmptyMedia>
                  <Laptop aria-hidden="true" />
                </EmptyMedia>
                <EmptyDescription>{t("hosted.devices.empty")}</EmptyDescription>
              </Empty>
            ) : (
              <Rows label={t("hosted.nav.devices")}>
                {inventory.enrolled.map((deviceId, index) => {
                  const fallback = t("hosted.devices.alias", { number: formatNumber(index + 1) });
                  const alias = deviceNames.get(deviceId) ?? fallback;
                  return (
                    <Row
                      key={deviceId}
                      icon={Laptop}
                      title={alias}
                      actions={
                        <>
                          {(locked || renames(capabilities)) && (
                            <IconActionButton
                              label={t("hosted.devices.rename", { alias })}
                              size="icon-sm"
                              disabled={vaultStatus === "unlocking"}
                              aria-busy={vaultStatus === "unlocking" || undefined}
                              onClick={() => void startRename(deviceId, alias)}
                            >
                              <Pencil aria-hidden="true" />
                            </IconActionButton>
                          )}
                          <IconActionButton
                            label={t("hosted.devices.revoke", { alias })}
                            tone="danger"
                            size="icon-sm"
                            tooltipAlign="end"
                            onClick={() => setTarget({ deviceId, alias })}
                          >
                            <Ban aria-hidden="true" />
                          </IconActionButton>
                        </>
                      }
                    />
                  );
                })}
              </Rows>
            )}
            {/* Below the list, which stays where it is. */}
            {inventory.vault === "rotate" && (
              <Alert as="output" tone="warning">
                {t("hosted.vault.rotateMeta")}
              </Alert>
            )}
          </Section>
        )}
      </InventoryView>
      <Dialog open={!!renaming} onOpenChange={(open) => !open && setRenaming(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("hosted.devices.renameTitle")}</DialogTitle>
          </DialogHeader>
          <form onSubmit={(e) => void saveRename(e)} data-xn-form="">
            <div data-xn-field="">
              <Label htmlFor="hosted-device-name">{t("hosted.vaultBridge.titleLabel")}</Label>
              <Input
                id="hosted-device-name"
                required
                value={renaming?.name ?? ""}
                onChange={(e) => setRenaming((prev) => (prev ? { ...prev, name: e.target.value } : null))}
              />
            </div>
            <DialogFooter>
              <Button type="button" variant="secondary" onClick={() => setRenaming(null)}>
                {t("common.cancel")}
              </Button>
              <Button type="submit" variant="primary" disabled={busy} aria-busy={busy || undefined}>
                {t("common.save")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={!!target}
        title={t("hosted.devices.revokeTitle", { alias: target?.alias ?? "" })}
        message={t("hosted.devices.revokeMessage")}
        confirmLabel={t("hosted.devices.revokeConfirm")}
        busy={busy}
        onConfirm={() => void revoke()}
        onCancel={() => setTarget(null)}
      />
    </>
  );
}
