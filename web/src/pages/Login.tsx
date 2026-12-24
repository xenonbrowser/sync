import { useEffect, useState } from "react";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { Trans, useTranslation } from "react-i18next";
import { Laptop, Loader2 } from "lucide-react";
import { useAuth } from "@/auth/context";
import { ApiError, createAuthRequest } from "@/api/client";
import { registerFormSchema } from "@/api/schemas";
import { authRequestFingerprint, generateAuthRequestPublicKey } from "@/crypto";
import Layout from "@/components/Layout";
import RecoveryCodeNotice from "@/components/RecoveryCodeNotice";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input, PasswordInput } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { serverVersionQueryOptions } from "@/lib/query";
import { isInsecureRemoteHttp } from "@/util/secure-context";
import { errorText } from "@/i18n/errors";

/** How often a waiting login-with-device request is checked. */
const DEVICE_LOGIN_POLL_MS = 3000;

interface DeviceLogin {
  id: string;
  secret: string;
  fingerprint: string;
  expiresAt: string;
}

export default function Login() {
  const { login, register, pollDeviceLogin } = useAuth();
  const { t } = useTranslation();
  const navigate = useNavigate();
  const search = useSearch({ from: "/login" });
  const wantsRegister = search.mode === "register";
  const [mode, setMode] = useState<"login" | "register">(wantsRegister ? "register" : "login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [understood, setUnderstood] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorField, setErrorField] = useState<"email" | "password" | "confirmPassword" | "understood" | null>(null);
  const [submitting, setSubmitting] = useState(false);
  // Set right after registering: the code is shown before entering the app.
  const [recoveryCode, setRecoveryCode] = useState<string | null>(null);
  const [deviceLogin, setDeviceLogin] = useState<DeviceLogin | null>(null);

  const versionQuery = useQuery(serverVersionQueryOptions);
  const registrationEnabled = versionQuery.data ? versionQuery.data.registrationEnabled !== false : null;

  useEffect(() => {
    if (!deviceLogin) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      try {
        const result = await pollDeviceLogin(deviceLogin.id, deviceLogin.secret);
        if (cancelled) return;
        if (result.status === "approved") {
          void navigate({ to: "/", replace: true });
          return;
        }
        if (result.status === "denied") {
          setDeviceLogin(null);
          setError(t("login.deviceDenied"));
          return;
        }
        if (result.status === "expired") {
          setDeviceLogin(null);
          setError(t("login.deviceExpired"));
          return;
        }
      } catch {
        // A network blip or a rate limit: keep waiting until it expires.
        if (cancelled) return;
      }
      if (Date.now() >= Date.parse(deviceLogin.expiresAt)) {
        setDeviceLogin(null);
        setError(t("login.deviceExpired"));
        return;
      }
      timer = setTimeout(tick, DEVICE_LOGIN_POLL_MS);
    };
    timer = setTimeout(tick, DEVICE_LOGIN_POLL_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [deviceLogin, pollDeviceLogin, navigate, t]);

  const registrationClosed = registrationEnabled === false;
  const activeMode = registrationClosed ? "login" : mode;
  const insecureHttp = isInsecureRemoteHttp(window.location.protocol, window.location.hostname);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setErrorField(null);
    if (activeMode === "register") {
      const parsed = registerFormSchema.safeParse({ email, password, confirmPassword, understood });
      if (!parsed.success) {
        const firstIssue = parsed.error.issues[0];
        const field = firstIssue?.path[0];
        if (field === "email" || field === "password" || field === "confirmPassword" || field === "understood") {
          setErrorField(field);
        }
        const key = firstIssue?.message;
        setError(key && key.startsWith("login.") ? t(key) : t("errors.generic"));
        return;
      }
    }
    setSubmitting(true);
    try {
      if (activeMode === "login") {
        await login(email, password);
        void navigate({ to: "/", replace: true });
      } else {
        setRecoveryCode(await register(email, password));
      }
    } catch (err) {
      setError(err instanceof ApiError ? errorText(err) : t("errors.generic"));
    } finally {
      setSubmitting(false);
    }
  }

  async function startDeviceLogin() {
    setError(null);
    setErrorField(null);
    if (!email.includes("@")) {
      setErrorField("email");
      setError(t("login.enterEmailFirst"));
      return;
    }
    setSubmitting(true);
    try {
      const publicKey = await generateAuthRequestPublicKey();
      const created = await createAuthRequest(email, publicKey);
      setDeviceLogin({ ...created, fingerprint: await authRequestFingerprint(publicKey) });
    } catch (err) {
      setError(err instanceof ApiError ? errorText(err) : t("errors.generic"));
    } finally {
      setSubmitting(false);
    }
  }

  if (recoveryCode) {
    return (
      <Layout variant="auth" title={t("login.subtitleSaveCode")}>
        <RecoveryCodeNotice
          code={recoveryCode}
          email={email}
          continueLabel={t("login.continue")}
          onContinue={() => void navigate({ to: "/", replace: true })}
        />
      </Layout>
    );
  }

  if (deviceLogin) {
    return (
      <Layout variant="auth" title={t("login.subtitleDevice")}>
        <div data-xn-form="">
          <p className="m-0 text-sm text-xn-text-secondary">{t("login.deviceIntro")}</p>
          <code data-xn-code-block="">{deviceLogin.fingerprint}</code>
          <div className="flex items-center gap-2.5 text-sm text-xn-text-secondary" aria-busy="true">
            <Loader2 className="h-4 w-4 animate-spin text-xn-accent motion-reduce:animate-none" aria-hidden="true" />
            <span>{t("login.deviceWaiting")}</span>
          </div>
          <div data-xn-form-actions="">
            <Button variant="secondary" onClick={() => setDeviceLogin(null)}>
              {t("common.cancel")}
            </Button>
          </div>
        </div>
      </Layout>
    );
  }

  return (
    <Layout variant="auth" title={activeMode === "login" ? t("login.subtitleLogin") : t("login.subtitleRegister")}>
      {insecureHttp && (
        <Alert role="alert" tone="warning" className="mb-4">
          <Trans i18nKey="login.insecureHttp" components={{ strong: <strong />, code: <code /> }} />
        </Alert>
      )}
      {registrationClosed && wantsRegister && (
        <Alert aria-live="polite" tone="info" className="mb-4">
          {t("login.registrationClosed")}
        </Alert>
      )}
      <form onSubmit={onSubmit} data-xn-form="">
        <div data-xn-field="">
          <Label htmlFor="login-email">{t("login.email")}</Label>
          <Input
            id="login-email"
            type="email"
            required
            autoComplete="username"
            aria-invalid={errorField === "email" || undefined}
            aria-describedby={error && errorField === "email" ? "login-form-error" : undefined}
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
              if (errorField === "email") setErrorField(null);
            }}
          />
        </div>
        <div data-xn-field="">
          <div className="flex items-baseline justify-between gap-2">
            <Label htmlFor="login-password">{t("login.password")}</Label>
            {activeMode === "login" && (
              <Link to="/recover" data-xn-link="muted" className="text-xs">
                {t("login.forgot")}
              </Link>
            )}
          </div>
          <PasswordInput
            id="login-password"
            required
            minLength={activeMode === "register" ? 12 : undefined}
            autoComplete={activeMode === "register" ? "new-password" : "current-password"}
            aria-invalid={errorField === "password" || undefined}
            aria-describedby={error && errorField === "password" ? "login-form-error" : undefined}
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
              if (errorField === "password") setErrorField(null);
            }}
          />
        </div>
        {activeMode === "register" && (
          <>
            <div data-xn-field="">
              <Label htmlFor="login-confirm-password">{t("login.confirmPassword")}</Label>
              <PasswordInput
                id="login-confirm-password"
                required
                autoComplete="new-password"
                aria-invalid={errorField === "confirmPassword" || undefined}
                aria-describedby={error && errorField === "confirmPassword" ? "login-form-error" : undefined}
                value={confirmPassword}
                onChange={(e) => {
                  setConfirmPassword(e.target.value);
                  if (errorField === "confirmPassword") setErrorField(null);
                }}
              />
            </div>
            <Alert tone="warning">{t("login.registerWarning")}</Alert>
            <div className="flex items-start gap-2.5">
              <Checkbox
                id="login-understood"
                checked={understood}
                aria-invalid={errorField === "understood" || undefined}
                aria-describedby={error && errorField === "understood" ? "login-form-error" : undefined}
                onCheckedChange={(checked) => {
                  setUnderstood(checked === true);
                  if (errorField === "understood") setErrorField(null);
                }}
                className="mt-0.5"
              />
              <Label htmlFor="login-understood" className="cursor-pointer font-normal text-xn-text-secondary">
                {t("login.understood")}
              </Label>
            </div>
          </>
        )}
        {error && (
          <Alert id="login-form-error" role="alert" tone="error">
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
          {activeMode === "login" ? t("login.signIn") : t("login.createAccount")}
        </Button>
        {activeMode === "login" && (
          <Button variant="secondary" disabled={submitting} onClick={startDeviceLogin} className="w-full">
            <Laptop className="h-4 w-4" aria-hidden="true" />
            <span>{t("login.logInWithDevice")}</span>
          </Button>
        )}
      </form>
      {!registrationClosed && (
        <div className="mt-5 flex justify-center border-t border-xn-border-subtle pt-4">
          <Button
            variant="link"
            className="h-auto px-2 py-1 text-sm"
            onClick={() => {
              setError(null);
              setErrorField(null);
              setMode(activeMode === "login" ? "register" : "login");
            }}
          >
            {activeMode === "login" ? t("login.needAccount") : t("login.haveAccount")}
          </Button>
        </div>
      )}
    </Layout>
  );
}
