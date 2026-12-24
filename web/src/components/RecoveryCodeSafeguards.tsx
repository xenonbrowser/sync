import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useAuth } from "../auth/context";
import * as api from "../api/client";
import {
  downloadRescueFile,
  loadPasskeyRecord,
  passkeySupported,
  savePasskeyRecord,
  sealWithNewPasskey,
  unsealWithPasskey,
} from "../passkey";
import { errorText as describe } from "../i18n/errors";
import { Download } from "lucide-react";
import { Alert } from "./ui/alert";
import { Button, IconActionButton } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

/** Typing the current recovery code back (docs/encryption.md §9.1): the
 * server compares only its derived key and sets the "confirmed" flag. */
export function ConfirmRecoveryCodeForm() {
  const { user, markRecoveryCodeConfirmed } = useAuth();
  const { t } = useTranslation();
  const [typed, setTyped] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const confirmed = user?.recoveryCodeConfirmed === true;

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setWorking(true);
    try {
      await api.confirmRecoveryCode(typed);
      markRecoveryCodeConfirmed();
      setTyped("");
    } catch (err) {
      setError(
        err instanceof api.ApiError && err.status === 401 ? t("safeguards.wrongCurrentGenerate") : describe(err),
      );
    } finally {
      setWorking(false);
    }
  }

  if (confirmed) {
    return (
      <Alert aria-live="polite" tone="success" className="mb-4 max-w-md">
        {t("safeguards.confirmed")}
      </Alert>
    );
  }

  return (
    <form onSubmit={onSubmit} data-xn-form="" className="mb-6 max-w-sm">
      <div data-xn-field="">
        <Label htmlFor="confirm-recovery-code">{t("safeguards.confirmLabel")}</Label>
        <Input
          id="confirm-recovery-code"
          variant="code"
          required
          spellCheck={false}
          placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX"
          aria-invalid={error ? "true" : undefined}
          aria-describedby={error ? "confirm-recovery-code-error" : undefined}
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
        />
        {error && (
          <p id="confirm-recovery-code-error" data-xn-field-error="" role="alert">
            {error}
          </p>
        )}
      </div>
      <div data-xn-form-actions="">
        <Button type="submit" variant="primary" disabled={working} aria-busy={working || undefined}>
          {working ? t("safeguards.checking") : t("safeguards.confirmButton")}
        </Button>
      </div>
    </form>
  );
}

/** Seals the recovery code under a passkey (docs/encryption.md §9.5). Needs
 * the current code typed in (checked by the server), then adds the passkey,
 * keeps the sealed copy in this browser and offers a rescue file. */
export function PasskeySection() {
  const { user, markRecoveryCodeConfirmed } = useAuth();
  const { t } = useTranslation();
  const email = user?.email ?? "";
  const [supported, setSupported] = useState<boolean | null>(null);
  const [record, setRecord] = useState(() => loadPasskeyRecord(email));
  const [typed, setTyped] = useState("");
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    passkeySupported().then((ok) => {
      if (!cancelled) setSupported(ok);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  if (supported === null) return null;
  if (!supported) {
    return <p className="m-0 text-sm text-xn-text-muted">{t("safeguards.noPasskeySupport")}</p>;
  }

  async function enrol(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setStatus(null);
    setBusy(true);
    try {
      // The server accepts only the current code, so a stale one is never sealed.
      await api.confirmRecoveryCode(typed);
      markRecoveryCodeConfirmed();
      const next = await sealWithNewPasskey(email, typed);
      savePasskeyRecord(next);
      downloadRescueFile(next);
      setRecord(next);
      setTyped("");
      setStatus(t("safeguards.passkeyAdded"));
    } catch (err) {
      setError(err instanceof api.ApiError && err.status === 401 ? t("safeguards.wrongCurrent") : describe(err));
    } finally {
      setBusy(false);
    }
  }

  async function check() {
    if (!record) return;
    setError(null);
    setStatus(null);
    setBusy(true);
    try {
      await api.confirmRecoveryCode(await unsealWithPasskey(record));
      markRecoveryCodeConfirmed();
      setStatus(t("safeguards.passkeyWorks"));
    } catch (err) {
      setError(err instanceof api.ApiError && err.status === 401 ? t("safeguards.passkeyOldCode") : describe(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex max-w-sm flex-col gap-4">
      {record && (
        <div className="flex flex-col gap-2 text-sm">
          <p className="m-0 text-xn-text-secondary">{t("safeguards.protects")}</p>
          <div data-xn-actions="">
            <Button variant="secondary" disabled={busy} aria-busy={busy || undefined} onClick={check}>
              {t("safeguards.checkWorks")}
            </Button>
            <IconActionButton label={t("safeguards.downloadRescue")} onClick={() => downloadRescueFile(record)}>
              <Download aria-hidden="true" />
            </IconActionButton>
          </div>
        </div>
      )}
      <form onSubmit={enrol} data-xn-form="">
        <div data-xn-field="">
          <Label htmlFor="passkey-current-code">
            {record ? t("safeguards.replaceLabel") : t("safeguards.typeCurrent")}
          </Label>
          <Input
            id="passkey-current-code"
            variant="code"
            required
            spellCheck={false}
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
          />
        </div>
        <div data-xn-form-actions="">
          <Button type="submit" variant="primary" disabled={busy} aria-busy={busy || undefined}>
            {busy ? t("safeguards.waitingPasskey") : t("safeguards.addPasskey")}
          </Button>
        </div>
      </form>
      {status && (
        <Alert aria-live="polite" tone="success">
          {status}
        </Alert>
      )}
      {error && (
        <Alert role="alert" tone="error">
          {error}
        </Alert>
      )}
    </div>
  );
}
