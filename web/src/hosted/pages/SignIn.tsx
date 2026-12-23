import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowLeft, KeyRound, Mail } from "lucide-react";
import Layout from "@/components/Layout";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { errorText } from "@/i18n/errors";
import { ProviderIcon } from "../ProviderIcon";
import { useHostedSession, useSignInMethods } from "../session";
import { EmailCodeForm } from "../ui";

function Divider({ label }: { label: string }) {
  return (
    <div className="my-1 flex items-center gap-3 text-xs text-xn-text-muted" aria-hidden="true">
      <span className="h-px flex-1 bg-xn-border-subtle" />
      <span>{label}</span>
      <span className="h-px flex-1 bg-xn-border-subtle" />
    </div>
  );
}

/** Sign-in and account creation. Supports passkeys, Apple, Google, GitHub, and
 * optional fingerprint-only email codes. */
export default function SignIn() {
  const { t } = useTranslation();
  const {
    ended,
    oauthBusy,
    oauthError,
    clearOAuthError,
    register,
    signInWithPasskey,
    signInWithProvider,
    requestEmailCode,
    signInWithEmailCode,
  } = useHostedSession();
  const methods = useSignInMethods();
  const [mode, setMode] = useState<"signIn" | "register">("signIn");
  const [emailSignIn, setEmailSignIn] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const disabled = busy || oauthBusy;
  const shownError = error ?? (oauthError ? errorText(oauthError) : null);

  async function run(work: () => Promise<void>) {
    setError(null);
    clearOAuthError();
    setBusy(true);
    try {
      await work();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  function switchMode(next: "signIn" | "register") {
    setError(null);
    clearOAuthError();
    setEmailSignIn(false);
    setMode(next);
  }

  function socialButtons() {
    return methods.providers.map((provider) => (
      <Button
        key={provider}
        variant="secondary"
        disabled={disabled}
        aria-busy={disabled || undefined}
        className="w-full"
        onClick={() => void run(() => signInWithProvider(provider))}
      >
        <ProviderIcon provider={provider} />
        <span>{t(`hosted.signIn.continueWith.${provider}`)}</span>
      </Button>
    ));
  }

  const title = mode === "signIn" ? t("hosted.signIn.signInHeading") : t("hosted.signIn.createHeading");

  return (
    <Layout variant="auth" title={title}>
      {ended && (
        <Alert as="output" tone="info" className="mb-4">
          {t(`hosted.signIn.ended.${ended}`)}
        </Alert>
      )}
      {shownError && (
        <Alert role="alert" tone="error" className="mb-4">
          {shownError}
        </Alert>
      )}

      {mode === "signIn" ? (
        emailSignIn ? (
          <div className="flex flex-col gap-2.5">
            <EmailCodeForm
              idPrefix="sign-in"
              className="w-full"
              fullWidth
              requestLabel={t("hosted.email.send")}
              request={requestEmailCode}
              verify={signInWithEmailCode}
            />
            <Button
              variant="secondary"
              disabled={disabled}
              className="w-full"
              onClick={() => {
                setError(null);
                clearOAuthError();
                setEmailSignIn(false);
              }}
            >
              <ArrowLeft className="h-4 w-4 rtl:rotate-180" aria-hidden="true" />
              <span>{t("hosted.signIn.otherOptions")}</span>
            </Button>
          </div>
        ) : (
          <div className="flex flex-col gap-2.5">
            <Button
              variant="primary"
              disabled={disabled}
              aria-busy={disabled || undefined}
              className="w-full"
              onClick={() => void run(signInWithPasskey)}
            >
              <KeyRound className="h-4 w-4" aria-hidden="true" />
              <span>{t("hosted.signIn.signInWithPasskey")}</span>
            </Button>
            {(methods.email || methods.providers.length > 0) && <Divider label={t("hosted.signIn.or")} />}
            {socialButtons()}
            {methods.email && (
              <Button
                variant="secondary"
                disabled={disabled}
                className="w-full"
                onClick={() => {
                  setError(null);
                  clearOAuthError();
                  setEmailSignIn(true);
                }}
              >
                <Mail className="h-4 w-4" aria-hidden="true" />
                <span>{t("hosted.signIn.signInWithEmail")}</span>
              </Button>
            )}
          </div>
        )
      ) : (
        <div className="flex flex-col gap-2.5">
          {socialButtons()}
          {methods.providers.length > 0 && <Divider label={t("hosted.signIn.or")} />}
          {methods.email && (
            <Button
              variant="secondary"
              disabled={disabled}
              aria-busy={disabled || undefined}
              className="w-full"
              onClick={() => void run(() => register(true))}
            >
              <Mail className="h-4 w-4" aria-hidden="true" />
              <span>{t("hosted.signIn.createWithEmail")}</span>
            </Button>
          )}
          <Button
            variant="secondary"
            disabled={disabled}
            aria-busy={disabled || undefined}
            className="w-full"
            onClick={() => void run(() => register(false))}
          >
            <KeyRound className="h-4 w-4" aria-hidden="true" />
            <span>{t("hosted.signIn.createWithoutEmail")}</span>
          </Button>
        </div>
      )}

      <div className="mt-5 flex justify-center border-t border-xn-border-subtle pt-4">
        <Button
          variant="link"
          className="px-2 py-1 text-sm"
          onClick={() => switchMode(mode === "signIn" ? "register" : "signIn")}
        >
          {mode === "signIn" ? t("hosted.signIn.createHeading") : t("hosted.signIn.signInHeading")}
        </Button>
      </div>
    </Layout>
  );
}
