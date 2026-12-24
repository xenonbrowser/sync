import { useEffect, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { Trans, useTranslation } from "react-i18next";
import { Loader2 } from "lucide-react";
import {
  accountKeyFromReset,
  ApiError,
  completeReset,
  createResetRequest,
  pollResetRequest,
  type AuthRequestCreated,
} from "../api/client";
import { accountKeyCheckPhrase, authRequestFingerprint, generateResetKeyPair, type ResetKeyPair } from "../crypto";
import Layout from "../components/Layout";
import RecoveryCodeNotice from "../components/RecoveryCodeNotice";
import { Alert } from "../components/ui/alert";
import { Button } from "../components/ui/button";
import { Checkbox } from "../components/ui/checkbox";
import { Input, LoginOfForm, PasswordInput } from "../components/ui/input";
import { Label } from "../components/ui/label";
import { errorText } from "../i18n/errors";

const POLL_MS = 3000;

interface Waiting extends AuthRequestCreated {
  fingerprint: string;
  keyPair: ResetKeyPair;
}

interface Approved {
  request: Waiting;
  accountKey: Uint8Array;
  checkPhrase: string;
}

/** "Forgot your password?" without the recovery code, when two of the
 * account's browsers are still connected (docs/encryption.md §9.4). Two
 * different extensions must approve; the second hands over the account key,
 * encrypted to this page, so the new password keeps all synced data. */
export default function ResetWithDevices() {
  const navigate = useNavigate();
  const { t } = useTranslation();
  const [email, setEmail] = useState("");
  const [waiting, setWaiting] = useState<Waiting | null>(null);
  const [approved, setApproved] = useState<Approved | null>(null);
  const [phraseMatches, setPhraseMatches] = useState(false);
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [newCode, setNewCode] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!waiting) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      try {
        const result = await pollResetRequest(waiting.id, waiting.secret);
        if (cancelled) return;
        if (result.status === "approved") {
          const accountKey = await accountKeyFromReset(waiting.keyPair.privateKey, waiting.id, result);
          if (cancelled) return;
          setApproved({ request: waiting, accountKey, checkPhrase: await accountKeyCheckPhrase(accountKey) });
          setWaiting(null);
          return;
        }
        if (result.status === "denied" || result.status === "expired") {
          setWaiting(null);
          setError(result.status === "denied" ? t("reset.denied") : t("reset.expired"));
          return;
        }
      } catch (err) {
        if (cancelled) return;
        if (err instanceof Error && !(err instanceof ApiError)) {
          // The approval didn't decrypt: not for this page.
          setWaiting(null);
          setError(t("reset.unreadable"));
          return;
        }
        // A network blip or a rate limit: keep waiting until it expires.
      }
      if (Date.now() >= Date.parse(waiting.expiresAt)) {
        setWaiting(null);
        setError(t("reset.expired"));
        return;
      }
      timer = setTimeout(tick, POLL_MS);
    };
    timer = setTimeout(tick, POLL_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [waiting, t]);

  async function start(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const keyPair = await generateResetKeyPair();
      const created = await createResetRequest(email, keyPair.publicKey);
      setWaiting({ ...created, keyPair, fingerprint: await authRequestFingerprint(keyPair.publicKey) });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSubmitting(false);
    }
  }

  async function finish(e: React.FormEvent) {
    e.preventDefault();
    if (!approved) return;
    setError(null);
    if (password !== confirmPassword) {
      setError(t("login.passwordsMismatch"));
      return;
    }
    setSubmitting(true);
    try {
      const { request, accountKey } = approved;
      setNewCode(await completeReset(request.id, request.secret, accountKey, password));
    } catch (err) {
      setError(err instanceof ApiError && err.status === 401 ? t("reset.invalid") : errorText(err));
    } finally {
      setSubmitting(false);
    }
  }

  let title = t("reset.subtitle");
  let body;
  if (newCode) {
    title = t("recover.done");
    body = (
      <div className="flex flex-col gap-4">
        <p className="m-0 text-sm text-xn-text-secondary">{t("recover.doneBody")}</p>
        <RecoveryCodeNotice
          code={newCode}
          email={email}
          continueLabel={t("recover.continue")}
          onContinue={() => void navigate({ to: "/login", replace: true })}
          confirmOnServer={false}
        />
      </div>
    );
  } else if (approved) {
    title = t("reset.twoApproved");
    body = (
      <form onSubmit={finish} data-xn-form="">
        <LoginOfForm email={email} />
        <p className="m-0 text-sm text-xn-text-secondary">{t("reset.checkPhraseIntro")}</p>
        <code data-xn-code-block="">{approved.checkPhrase}</code>
        <div className="flex items-start gap-2.5">
          <Checkbox
            id="reset-phrase-matches"
            checked={phraseMatches}
            onCheckedChange={(checked) => setPhraseMatches(checked === true)}
            className="mt-0.5"
          />
          <Label htmlFor="reset-phrase-matches" className="cursor-pointer font-normal text-xn-text-secondary">
            {t("reset.phraseMatches")}
          </Label>
        </div>
        <div data-xn-field="">
          <Label htmlFor="reset-new-password">{t("recover.newPassword")}</Label>
          <PasswordInput
            id="reset-new-password"
            required
            minLength={12}
            autoComplete="new-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </div>
        <div data-xn-field="">
          <Label htmlFor="reset-confirm-password">{t("recover.confirmNewPassword")}</Label>
          <PasswordInput
            id="reset-confirm-password"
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
          disabled={!phraseMatches || submitting}
          aria-busy={submitting || undefined}
          className="w-full"
        >
          {submitting ? t("recover.submitting") : t("recover.submit")}
        </Button>
      </form>
    );
  } else if (waiting) {
    body = (
      <div data-xn-form="">
        <p className="m-0 text-sm text-xn-text-secondary">
          <Trans i18nKey="reset.intro" components={{ strong: <strong /> }} />
        </p>
        <code data-xn-code-block="">{waiting.fingerprint}</code>
        <div className="flex items-center gap-2.5 text-sm text-xn-text-secondary" aria-busy="true">
          <Loader2 className="h-4 w-4 animate-spin text-xn-accent motion-reduce:animate-none" aria-hidden="true" />
          <span>{t("reset.waiting")}</span>
        </div>
        <div data-xn-form-actions="">
          <Button variant="secondary" onClick={() => setWaiting(null)}>
            {t("common.cancel")}
          </Button>
        </div>
      </div>
    );
  } else {
    body = (
      <>
        <form onSubmit={start} data-xn-form="">
          <div data-xn-field="">
            <Label htmlFor="reset-email">{t("login.email")}</Label>
            <Input
              id="reset-email"
              type="email"
              required
              autoComplete="username"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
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
            {submitting ? t("reset.starting") : t("reset.start")}
          </Button>
        </form>
        <div className="mt-6 flex flex-col gap-3 border-t border-xn-border-subtle pt-4 text-sm text-xn-text-muted">
          <p className="m-0">{t("reset.help")}</p>
          <div>
            <Link to="/recover" data-xn-link="muted">
              {t("reset.useCode")}
            </Link>
          </div>
        </div>
      </>
    );
  }

  return (
    <Layout variant="auth" title={title}>
      {body}
    </Layout>
  );
}
