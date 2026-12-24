import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { Trans, useTranslation } from "react-i18next";
import { ApiError, recoverAccount } from "../api/client";
import Layout from "../components/Layout";
import RecoveryCodeNotice from "../components/RecoveryCodeNotice";
import { Alert } from "../components/ui/alert";
import { Button } from "../components/ui/button";
import { Input, PasswordInput } from "../components/ui/input";
import { Label } from "../components/ui/label";
import { errorText } from "../i18n/errors";
import {
  loadPasskeyRecord,
  parseRescueFile,
  passkeySupported,
  savePasskeyRecord,
  unsealWithPasskey,
  type PasskeyRecord,
} from "../passkey";

/** "Forgot your password?": sets a new password with the recovery code
 * (docs/encryption.md §9.1). The account key, and so every synced item,
 * stays the same; the code is replaced by a new one, shown once. */
export default function Recover() {
  const navigate = useNavigate();
  const { t } = useTranslation();
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [newCode, setNewCode] = useState<string | null>(null);
  const [passkeyOk, setPasskeyOk] = useState(false);
  const [rescue, setRescue] = useState<PasskeyRecord | null>(null);
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let cancelled = false;
    passkeySupported().then((ok) => {
      if (!cancelled) setPasskeyOk(ok);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  /** Unseals the recovery code with the passkey and fills it in; the usual
   * reset below does the rest. */
  async function usePasskey() {
    setError(null);
    const record = rescue ?? loadPasskeyRecord(email);
    if (!record) {
      setError(email.includes("@") ? t("recover.noPasskeyForEmail") : t("recover.enterEmailOrFile"));
      return;
    }
    setPasskeyBusy(true);
    try {
      setCode(await unsealWithPasskey(record));
      // Kept here so the new code can be sealed with the same passkey after.
      savePasskeyRecord(record);
      if (!email) setEmail(record.email);
    } catch (err) {
      setError(errorText(err, "errors.passkeyUnused"));
    } finally {
      setPasskeyBusy(false);
    }
  }

  async function onRescueFile(file: File | undefined) {
    if (!file) return;
    setError(null);
    try {
      const record = parseRescueFile(await file.text());
      setRescue(record);
      setEmail(record.email);
    } catch (err) {
      setError(errorText(err, "errors.rescueUnreadable"));
    }
  }

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (password !== confirmPassword) {
      setError(t("login.passwordsMismatch"));
      return;
    }
    setSubmitting(true);
    try {
      setNewCode(await recoverAccount(email, code, password));
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setError(t("recover.noMatch"));
      } else {
        setError(errorText(err));
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Layout variant="auth" title={newCode ? t("recover.done") : t("recover.subtitle")}>
      {newCode ? (
        <div className="flex flex-col gap-4">
          <p className="m-0 text-sm text-xn-text-secondary">{t("recover.doneBody")}</p>
          <RecoveryCodeNotice
            code={newCode}
            email={email}
            continueLabel={t("recover.continue")}
            confirmOnServer={false}
            onContinue={() => void navigate({ to: "/login", replace: true })}
          />
        </div>
      ) : (
        <>
          <form onSubmit={onSubmit} data-xn-form="">
            <div data-xn-field="">
              <Label htmlFor="recover-email">{t("login.email")}</Label>
              <Input
                id="recover-email"
                type="email"
                required
                autoComplete="username"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </div>
            <div data-xn-field="">
              <Label htmlFor="recover-code">{t("recover.code")}</Label>
              <Input
                id="recover-code"
                variant="code"
                required
                spellCheck={false}
                placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX"
                value={code}
                onChange={(e) => setCode(e.target.value)}
              />
            </div>
            <div data-xn-field="">
              <Label htmlFor="recover-new-password">{t("recover.newPassword")}</Label>
              <PasswordInput
                id="recover-new-password"
                required
                minLength={12}
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </div>
            <div data-xn-field="">
              <Label htmlFor="recover-confirm-password">{t("recover.confirmNewPassword")}</Label>
              <PasswordInput
                id="recover-confirm-password"
                required
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
              />
            </div>
            {error && (
              <Alert role="alert" tone="error">
                {error}
              </Alert>
            )}
            <Button
              type="submit"
              variant="primary"
              disabled={submitting}
              aria-busy={submitting || undefined}
              className="w-full"
            >
              {submitting ? t("recover.submitting") : t("recover.submit")}
            </Button>
          </form>
          {passkeyOk && (
            <div className="mt-6 flex flex-col gap-3 border-t border-xn-border-subtle pt-4">
              <p className="m-0 text-sm text-xn-text-muted">{t("recover.passkeyQuestion")}</p>
              <div data-xn-actions="">
                <Button
                  variant="secondary"
                  disabled={passkeyBusy}
                  aria-busy={passkeyBusy || undefined}
                  onClick={usePasskey}
                >
                  {passkeyBusy ? t("recover.waiting") : t("recover.usePasskey")}
                </Button>
                <Button variant="secondary" onClick={() => fileInput.current?.click()}>
                  {rescue ? t("recover.rescueLoaded") : t("recover.chooseRescue")}
                </Button>
                <input
                  ref={fileInput}
                  type="file"
                  accept="application/json,.json"
                  tabIndex={-1}
                  aria-label={t("recover.chooseRescue")}
                  className="hidden"
                  onChange={(e) => onRescueFile(e.target.files?.[0])}
                />
              </div>
            </div>
          )}
          <div className="mt-6 flex flex-col gap-3 border-t border-xn-border-subtle pt-4 text-sm text-xn-text-muted">
            <p className="m-0">
              <Trans i18nKey="recover.forgotBoth" components={{ anchor: <Link to="/reset" data-xn-link="" /> }} />
            </p>
            <p className="m-0">{t("recover.lostBoth")}</p>
            <div>
              <Link to="/login" data-xn-link="muted">
                {t("recover.back")}
              </Link>
            </div>
          </div>
        </>
      )}
    </Layout>
  );
}
