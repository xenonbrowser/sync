import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { Ban, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { useAuth } from "@/auth/context";
import * as api from "@/api/client";
import { PageHeader } from "@/components/PageHeader";
import RecoveryCodeNotice from "@/components/RecoveryCodeNotice";
import { ConfirmRecoveryCodeForm, PasskeySection } from "@/components/RecoveryCodeSafeguards";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button, IconActionButton } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyMedia } from "@/components/ui/empty";
import { Input, LoginOfForm, PasswordInput } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { LoadingSkeleton } from "@/components/ui/skeleton";
import { errorText } from "@/i18n/errors";
import { formatDateTime } from "@/i18n/format";
import {
  getSessionGeneration,
  isCurrentSession,
  queryKeys,
  sessionsQueryOptions,
  settingsQueryOptions,
  useDelayedLoading,
} from "@/lib/query";

function ChangePasswordForm() {
  const { t } = useTranslation();
  const { user } = useAuth();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setStatus(null);
    try {
      await api.changePassword(current, next);
      const msg = t("security.passwordUpdated");
      setStatus(msg);
      toast.success(msg);
      setCurrent("");
      setNext("");
    } catch (err) {
      setError(errorText(err));
    }
  }

  return (
    <form onSubmit={onSubmit} data-xn-form="" className="max-w-sm">
      <LoginOfForm email={user?.email} />
      <div data-xn-field="">
        <Label htmlFor="security-current-password">{t("security.currentPassword")}</Label>
        <PasswordInput
          id="security-current-password"
          required
          autoComplete="current-password"
          value={current}
          onChange={(e) => setCurrent(e.target.value)}
        />
      </div>
      <div data-xn-field="">
        <Label htmlFor="security-new-password">{t("security.newPassword")}</Label>
        <PasswordInput
          id="security-new-password"
          required
          minLength={12}
          autoComplete="new-password"
          value={next}
          onChange={(e) => setNext(e.target.value)}
        />
      </div>
      {error && (
        <Alert role="alert" tone="error">
          {error}
        </Alert>
      )}
      {status && (
        <Alert aria-live="polite" tone="success">
          {status}
        </Alert>
      )}
      <div data-xn-form-actions="">
        <Button type="submit" variant="primary">
          {t("security.updatePassword")}
        </Button>
      </div>
    </form>
  );
}

function RecoveryCodeForm({ onShowing }: { onShowing: (showing: boolean) => void }) {
  const { user, markRecoveryCodeUnconfirmed } = useAuth();
  const { t } = useTranslation();
  const [password, setPassword] = useState("");
  const [code, setCode] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setWorking(true);
    try {
      setCode(await api.regenerateRecoveryCode(password));
      markRecoveryCodeUnconfirmed();
      onShowing(true);
      setPassword("");
    } catch (err) {
      setError(
        err instanceof api.ApiError && err.status === 401 ? t("security.wrongPasswordRecovery") : errorText(err),
      );
    } finally {
      setWorking(false);
    }
  }

  if (code) {
    return (
      <div className="max-w-md">
        <RecoveryCodeNotice
          code={code}
          email={user?.email ?? ""}
          continueLabel={t("security.done")}
          onContinue={() => {
            setCode(null);
            onShowing(false);
          }}
        />
      </div>
    );
  }

  return (
    <form onSubmit={onSubmit} data-xn-form="" className="max-w-sm">
      <LoginOfForm email={user?.email} />
      <div data-xn-field="">
        <Label htmlFor="security-recovery-password">{t("security.yourPassword")}</Label>
        <PasswordInput
          id="security-recovery-password"
          required
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </div>
      {error && (
        <Alert role="alert" tone="error">
          {error}
        </Alert>
      )}
      <div data-xn-form-actions="">
        <Button type="submit" variant="primary" disabled={working} aria-busy={working || undefined}>
          {working ? t("security.generating") : t("security.generate")}
        </Button>
      </div>
    </form>
  );
}

const DELETE_CONFIRMATION_WORD = "DELETE";

function DeleteAccountForm() {
  const { user, deleteAccount } = useAuth();
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  const confirmed = confirmation === DELETE_CONFIRMATION_WORD && password.length > 0;

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!confirmed) return;
    setError(null);
    setDeleting(true);
    try {
      await deleteAccount(password);
      void navigate({ to: "/login", replace: true });
    } catch (err) {
      setError(err instanceof api.ApiError && err.status === 401 ? t("security.wrongPasswordDelete") : errorText(err));
      setDeleting(false);
    }
  }

  return (
    <form onSubmit={onSubmit} data-xn-form="" className="max-w-sm">
      <LoginOfForm email={user?.email} />
      <div data-xn-field="">
        <Label htmlFor="security-delete-password">{t("security.yourPassword")}</Label>
        <PasswordInput
          id="security-delete-password"
          required
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </div>
      <div data-xn-field="">
        <Label htmlFor="security-delete-confirm">
          {t("security.typeToConfirm", { word: DELETE_CONFIRMATION_WORD })}
        </Label>
        <Input
          id="security-delete-confirm"
          required
          value={confirmation}
          onChange={(e) => setConfirmation(e.target.value)}
        />
      </div>
      {error && (
        <Alert role="alert" tone="error">
          {error}
        </Alert>
      )}
      <div data-xn-form-actions="">
        <Button type="submit" variant="danger" disabled={!confirmed || deleting} aria-busy={deleting || undefined}>
          {deleting ? t("security.deleting") : t("security.deleteButton")}
        </Button>
      </div>
    </form>
  );
}

function SessionsList() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const sessionsQuery = useQuery(sessionsQueryOptions);
  const sessions = sessionsQuery.data ?? [];
  const showSpinner = useDelayedLoading(sessionsQuery.isPending);

  const revokeMutation = useMutation({
    mutationFn: (id: string) => api.revokeSession(id),
    onMutate: () => ({ sessionGen: getSessionGeneration() }),
    onSuccess: async (_data, _id, context) => {
      if (!context || !isCurrentSession(context.sessionGen)) return;
      await queryClient.invalidateQueries({ queryKey: queryKeys.sessions });
      toast.success(t("security.sessionRevoked"));
    },
    onError: (err, _id, context) => {
      if (context && !isCurrentSession(context.sessionGen)) return;
      toast.error(errorText(err));
    },
  });

  if (sessionsQuery.error) {
    return (
      <Alert role="alert" tone="error">
        {errorText(sessionsQuery.error)}
      </Alert>
    );
  }

  if (sessionsQuery.isPending) {
    return showSpinner ? <LoadingSkeleton label={t("common.loading")} rows={2} className="max-w-2xl" /> : null;
  }

  if (sessions.length === 0) {
    return (
      <Empty className="max-w-2xl">
        <EmptyMedia>
          <ShieldCheck aria-hidden="true" />
        </EmptyMedia>
        <EmptyDescription>{t("security.noSessions")}</EmptyDescription>
      </Empty>
    );
  }

  return (
    <div className="xn-glass-panel max-w-2xl px-5">
      <ul data-xn-list="">
        {sessions.map((s) => (
          <li key={s.id} data-xn-row="" className="px-0">
            <div data-xn-row-main="">
              <div data-xn-row-title="" className="flex flex-wrap items-center gap-2">
                <span>{s.userAgent ?? t("security.unknownBrowser")}</span>
                {s.current && <Badge tone="success">{t("security.thisSession")}</Badge>}
              </div>
              <div data-xn-row-meta="">
                {t("security.sessionCreated", {
                  ip: s.ipAddress ?? t("security.unknownIp"),
                  date: formatDateTime(s.createdAt),
                })}
              </div>
            </div>
            {!s.current && (
              <div data-xn-row-actions="">
                <IconActionButton
                  label={t("common.revoke")}
                  tone="danger"
                  size="icon-sm"
                  tooltipAlign="end"
                  disabled={revokeMutation.isPending}
                  onClick={() => revokeMutation.mutate(s.id)}
                >
                  <Ban aria-hidden="true" />
                </IconActionButton>
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

export default function Security() {
  const { t } = useTranslation();
  const settingsQuery = useQuery(settingsQueryOptions);
  const settings = settingsQuery.data;
  const [newCodeShown, setNewCodeShown] = useState(false);
  const showSettingsSpinner = useDelayedLoading(settingsQuery.isPending);

  return (
    <div>
      <section data-xn-section="">
        <PageHeader title={t("security.title")} />
      </section>

      <section data-xn-section="">
        <h2 className="m-0 text-base font-semibold text-xn-text">{t("security.encryptionHeading")}</h2>
        {!settings ? (
          showSettingsSpinner ? (
            <LoadingSkeleton label={t("common.loading")} rows={1} className="max-w-2xl" />
          ) : null
        ) : (
          <Alert tone={settings.requireEncryption ? "success" : "warning"}>
            {settings.requireEncryption ? t("security.encryptionRequired") : t("security.encryptionNotRequired")}
          </Alert>
        )}
      </section>

      <section data-xn-section="">
        <h2 className="m-0 text-base font-semibold text-xn-text">{t("security.sessionsHeading")}</h2>
        <SessionsList />
      </section>

      <section data-xn-section="">
        <h2 className="m-0 text-base font-semibold text-xn-text">{t("security.changePasswordHeading")}</h2>
        <Alert tone="info">{t("security.changePasswordInfo")}</Alert>
        <ChangePasswordForm />
      </section>

      <section data-xn-section="">
        <h2 className="m-0 text-base font-semibold text-xn-text">{t("security.recoveryHeading")}</h2>
        <Alert tone="info">{t("security.recoveryInfo")}</Alert>
        {!newCodeShown && <ConfirmRecoveryCodeForm />}
        <RecoveryCodeForm onShowing={setNewCodeShown} />
      </section>

      <section data-xn-section="">
        <h2 className="m-0 text-base font-semibold text-xn-text">{t("security.passkeyHeading")}</h2>
        <Alert tone="info">{t("security.passkeyInfo")}</Alert>
        <PasskeySection />
      </section>

      <section data-xn-section="">
        <h2 className="m-0 text-base font-semibold text-xn-danger">{t("security.dangerHeading")}</h2>
        <Alert tone="error">{t("security.dangerInfo")}</Alert>
        <DeleteAccountForm />
      </section>
    </div>
  );
}
