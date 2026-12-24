import { useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api/client";
import { useAuth } from "../auth/context";
import { errorText } from "../i18n/errors";
import { Button } from "./ui/button";
import { LoginOfForm, PasswordInput } from "./ui/input";
import { Label } from "./ui/label";

/** Asks for the password to bring the account key back into memory (after a
 * reload or an auto-lock). Shared by the pages that need it. */
export default function UnlockForm() {
  const { t } = useTranslation();
  const { user } = useAuth();
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await api.unlockAccountKey(password);
      setPassword("");
    } catch (err) {
      setError(err instanceof api.ApiError && err.status === 401 ? t("vault.wrongPassword") : errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={onSubmit} data-xn-form="" className="xn-glass-panel max-w-md p-6">
      <LoginOfForm email={user?.email} />
      <p className="m-0 text-sm text-xn-text-secondary">{t("vault.lockedIntro")}</p>
      <div data-xn-field="">
        <Label htmlFor="vault-password">{t("vault.password")}</Label>
        <PasswordInput
          id="vault-password"
          required
          autoComplete="current-password"
          aria-invalid={error ? "true" : undefined}
          aria-describedby={error ? "vault-password-error" : undefined}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        {error && (
          <p id="vault-password-error" data-xn-field-error="" role="alert">
            {error}
          </p>
        )}
      </div>
      <div data-xn-form-actions="">
        <Button type="submit" variant="primary" disabled={busy} aria-busy={busy || undefined}>
          {busy ? t("vault.unlocking") : t("vault.unlock")}
        </Button>
      </div>
    </form>
  );
}
