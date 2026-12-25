import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowLeft, KeyRound, LoaderCircle, Mail } from "lucide-react";
import { toast } from "sonner";
import Layout from "@/components/Layout";
import { Alert } from "@/components/ui/alert";
import { Button, IconActionButton } from "@/components/ui/button";
import { errorText } from "@/i18n/errors";
import { ProviderIcon } from "../ProviderIcon";
import { useHostedSession, useSignInMethods } from "../session";
import { EmailCodeForm } from "../ui";

const METHOD_BUTTON = "h-12 flex-1 text-xn-text [&_svg]:h-5 [&_svg]:w-5";

/** The sign-in needs nothing more from the person. */
export function FinishingSignIn() {
  const { t } = useTranslation();
  return (
    <Layout variant="auth" title={t("hosted.signIn.finishing")}>
      <LoaderCircle aria-hidden="true" className="mx-auto h-8 w-8 animate-spin text-xn-accent" />
    </Layout>
  );
}

/** An app's sign-in that ended here instead of in the app. */
export function ReturnToApp() {
  const { t } = useTranslation();
  return (
    <Layout variant="auth" title={t("hosted.signIn.returnToApp")}>
      <p className="text-center text-sm text-xn-text-secondary">{t("hosted.signIn.returnToAppHint")}</p>
    </Layout>
  );
}

/** Sign-in and account creation: a passkey first, then the other methods as
 * icons. An email code only signs in to an account that already has the
 * address, so creating an account does not offer it. */
export default function SignIn() {
  const { t } = useTranslation();
  const {
    ended,
    oauthBusy,
    oauthError,
    register,
    signInWithPasskey,
    signInWithProvider,
    requestEmailCode,
    signInWithEmailCode,
  } = useHostedSession();
  const methods = useSignInMethods();
  const [view, setView] = useState<"signIn" | "email" | "register">("signIn");
  const [busy, setBusy] = useState(false);

  const creating = view === "register";
  const withEmail = methods.email && !creating;

  async function run(work: () => Promise<void>) {
    setBusy(true);
    try {
      await work();
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  // Back from Apple, Google or GitHub.
  if (oauthBusy) return <FinishingSignIn />;

  return (
    <Layout variant="auth" title={t(creating ? "hosted.signIn.createHeading" : "hosted.signIn.signInHeading")}>
      {ended && (
        <Alert as="output" tone="info" className="mb-4">
          {t(`hosted.signIn.ended.${ended}`)}
        </Alert>
      )}
      {!!oauthError && (
        <Alert role="alert" tone="error" className="mb-4">
          {errorText(oauthError)}
        </Alert>
      )}

      {view === "email" ? (
        <>
          <div className="absolute start-4 top-4">
            <IconActionButton
              label={t("hosted.signIn.otherOptions")}
              tone="ghost"
              tooltipAlign="start"
              onClick={() => setView("signIn")}
            >
              <ArrowLeft aria-hidden="true" className="rtl:rotate-180" />
            </IconActionButton>
          </div>
          <EmailCodeForm
            idPrefix="sign-in"
            focusOnOpen
            className="w-full"
            fullWidth
            hint={t("hosted.signIn.emailHint")}
            sent={t("hosted.signIn.emailSent")}
            requestLabel={t("hosted.email.send")}
            request={requestEmailCode}
            verify={signInWithEmailCode}
          />
        </>
      ) : (
        <>
          <Button
            variant="primary"
            disabled={busy}
            aria-busy={busy || undefined}
            className="min-h-12 w-full"
            onClick={() => void run(creating ? register : signInWithPasskey)}
          >
            <KeyRound className="h-4 w-4" aria-hidden="true" />
            <span>{t(creating ? "hosted.signIn.createWithPasskey" : "hosted.signIn.signInWithPasskey")}</span>
          </Button>
          {(withEmail || methods.providers.length > 0) && (
            <>
              <div className="my-4 flex items-center gap-3 text-xs text-xn-text-muted" aria-hidden="true">
                <span className="h-px flex-1 bg-xn-border-subtle" />
                <span>{t("hosted.signIn.or")}</span>
                <span className="h-px flex-1 bg-xn-border-subtle" />
              </div>
              <div className="flex gap-2.5">
                {methods.providers.map((provider) => (
                  <IconActionButton
                    key={provider}
                    label={t(`hosted.signIn.continueWith.${provider}`)}
                    disabled={busy}
                    className={METHOD_BUTTON}
                    onClick={() => void run(() => signInWithProvider(provider))}
                  >
                    <ProviderIcon provider={provider} />
                  </IconActionButton>
                ))}
                {withEmail && (
                  <IconActionButton
                    label={t("hosted.signIn.signInWithEmail")}
                    disabled={busy}
                    className={METHOD_BUTTON}
                    onClick={() => setView("email")}
                  >
                    <Mail aria-hidden="true" />
                  </IconActionButton>
                )}
              </div>
            </>
          )}
        </>
      )}

      <div className="mt-5 -mb-2 flex flex-wrap items-center justify-center text-sm text-xn-text-secondary">
        <span>{t(creating ? "hosted.signIn.haveAccount" : "hosted.signIn.newHere")}</span>
        <Button variant="link" className="px-2 py-1 text-sm" onClick={() => setView(creating ? "signIn" : "register")}>
          {t(creating ? "hosted.signIn.signInHeading" : "hosted.signIn.createHeading")}
        </Button>
      </div>
    </Layout>
  );
}
