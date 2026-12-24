import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useAuth } from "../auth/context";
import { confirmRecoveryCode } from "../api/client";
import { recoveryCodesMatch } from "../crypto";
import {
  downloadRescueFile,
  loadPasskeyRecord,
  passkeySupported,
  resealWithPasskey,
  savePasskeyRecord,
  sealWithNewPasskey,
} from "../passkey";
import { Check, Copy, Download, Printer } from "lucide-react";
import { toast } from "sonner";
import { recoveryKitDate, recoveryKitSteps, recoveryKitText, recoveryKitWarning } from "../util/recovery-kit";
import { errorText } from "../i18n/errors";
import { Alert } from "./ui/alert";
import { Badge } from "./ui/badge";
import { Button, IconActionButton } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

/** Shows a recovery code once (docs/encryption.md §9.1) and keeps the user
 * on this screen until they type it back: the server keeps only a hash, so it
 * can never show the code again. Pasting is allowed; this checks that the
 * user holds a copy, not that they remember it.
 *
 * `confirmOnServer` (default true) records the confirmation on the account,
 * which needs a signed-in session. The recovery page has none, so it passes
 * false; the dashboard then asks again until the code is confirmed. */
export default function RecoveryCodeNotice({
  code,
  email,
  continueLabel,
  onContinue,
  confirmOnServer = true,
}: {
  code: string;
  email: string;
  continueLabel: string;
  onContinue: () => void;
  confirmOnServer?: boolean;
}) {
  const { markRecoveryCodeConfirmed } = useAuth();
  const { t } = useTranslation();
  const [typed, setTyped] = useState("");
  const [copied, setCopied] = useState(false);
  const [generatedAt] = useState(() => new Date());
  const [continuing, setContinuing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const matches = recoveryCodesMatch(typed, code);

  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      toast.success(t("notice.copied"));
    } catch {
      setCopied(false);
    }
  }

  const kit = { email, serverUrl: window.location.origin, code, generatedAt };

  function download() {
    const url = URL.createObjectURL(new Blob([recoveryKitText(kit, t)], { type: "text/plain" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "xenon-sync-recovery-kit.txt";
    link.click();
    // Revoked after the click has started the download, not before.
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function onDone() {
    setError(null);
    if (confirmOnServer) {
      setContinuing(true);
      try {
        await confirmRecoveryCode(code);
        markRecoveryCodeConfirmed();
      } catch {
        setError(t("notice.saveFailed"));
        setContinuing(false);
        return;
      }
    }
    onContinue();
  }

  const copyLabel = copied ? t("notice.copied") : t("notice.copy");

  return (
    <div data-xn-form="">
      <p className="m-0 text-sm text-xn-text-secondary">{t("notice.intro")}</p>
      <code data-xn-code-block="">{code}</code>
      <div data-xn-actions="">
        <IconActionButton label={copyLabel} tooltipAlign="start" onClick={copy}>
          {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
        </IconActionButton>
        <IconActionButton label={t("notice.print")} onClick={() => window.print()}>
          <Printer aria-hidden="true" />
        </IconActionButton>
        <IconActionButton label={t("notice.download")} onClick={download}>
          <Download aria-hidden="true" />
        </IconActionButton>
      </div>
      <Alert tone="warning">{t("notice.keepOffline")}</Alert>
      <div data-xn-field="">
        <Label htmlFor="recovery-code-confirm">{t("notice.typeLabel")}</Label>
        <Input
          id="recovery-code-confirm"
          variant="code"
          data-xn-state={matches ? "valid" : undefined}
          spellCheck={false}
          placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX"
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
        />
        {typed.length > 0 && !matches && (
          <output data-xn-hint="" aria-live="polite">
            {t("notice.noMatch")}
          </output>
        )}
        {matches && (
          <Badge tone="success" aria-live="polite" className="self-start">
            {t("notice.matches")}
          </Badge>
        )}
      </div>
      {matches && <PasskeySeal code={code} email={email} />}
      {error && (
        <Alert role="alert" tone="error">
          {error}
        </Alert>
      )}
      <div data-xn-form-actions="">
        <Button
          variant="primary"
          disabled={!matches || continuing}
          aria-busy={continuing || undefined}
          onClick={onDone}
        >
          {continuing ? t("notice.saving") : continueLabel}
        </Button>
      </div>

      <section className="recovery-kit-print hidden" aria-hidden="true">
        <h1 className="text-[20pt] font-semibold">{t("kit.title")}</h1>
        <p>
          {t("kit.account")}: {email}
        </p>
        <p>
          {t("kit.server")}: {kit.serverUrl}
        </p>
        <p>
          {t("kit.generated")}: {recoveryKitDate(generatedAt)}
        </p>
        <p className="my-[16pt] font-mono text-[16pt]">{code}</p>
        <p>{t("kit.ifForget")}</p>
        <ol>
          {recoveryKitSteps(t).map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ol>
        <p>{recoveryKitWarning(t)}</p>
      </section>
    </div>
  );
}

/** Optional: protects this code with a passkey (docs/encryption.md §9.5). An
 * existing passkey record is re-sealed with the new code; otherwise a passkey
 * can be added. Never blocks continuing. */
function PasskeySeal({ code, email }: { code: string; email: string }) {
  const { t } = useTranslation();
  const [supported, setSupported] = useState(false);
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const existing = loadPasskeyRecord(email);

  useEffect(() => {
    let cancelled = false;
    passkeySupported().then((ok) => {
      if (!cancelled) setSupported(ok);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  if (!supported) return null;
  if (done) {
    return (
      <Alert aria-live="polite" tone="success">
        {t("notice.passkeyUpdated")}
      </Alert>
    );
  }

  async function run() {
    setError(null);
    setBusy(true);
    try {
      const record = existing ? await resealWithPasskey(existing, code) : await sealWithNewPasskey(email, code);
      savePasskeyRecord(record);
      downloadRescueFile(record);
      setDone(true);
    } catch (err) {
      setError(errorText(err, "errors.passkeyUnused"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-3 border-t border-xn-border-subtle pt-3">
      <p className="m-0 text-sm text-xn-text-secondary">
        {existing ? t("notice.passkeyExisting") : t("notice.passkeyNew")}
      </p>
      {error && (
        <Alert role="alert" tone="error">
          {error}
        </Alert>
      )}
      <div data-xn-form-actions="">
        <Button variant="secondary" disabled={busy} aria-busy={busy || undefined} onClick={run}>
          {busy ? t("notice.waitingPasskey") : existing ? t("notice.updatePasskey") : t("notice.addPasskey")}
        </Button>
      </div>
    </div>
  );
}
