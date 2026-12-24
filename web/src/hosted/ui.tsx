import { useEffect, useRef, useState, type ComponentType, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { ArrowLeft, Eraser, Plus, RotateCcw, SquareArrowOutUpRight, Trash2, type LucideIcon } from "lucide-react";
import { toast } from "sonner";
import ConfirmDialog from "@/components/ConfirmDialog";
import { PageHeader } from "@/components/PageHeader";
import { Alert } from "@/components/ui/alert";
import { Button, IconActionButton } from "@/components/ui/button";
import { FilterChips, type FilterConfig } from "@/components/ui/filter-popover";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { LoadingSkeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { INSTALL_GUIDE_URL } from "@/design";
import { errorText } from "@/i18n/errors";
import { formatDateTime } from "@/i18n/format";
import type { Inventory } from "./api";
import { openInClient, type HandoffAction, type RestorePreset } from "./handoff";
import { useHostedSession } from "./session";

/** The one column every portal page uses. */
export const PAGE = "mx-auto w-full max-w-3xl";

/** An open section heading with optional trailing icon actions. */
export function Section({
  title,
  danger = false,
  actions,
  children,
}: {
  title: string;
  danger?: boolean;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const heading = (
    <h2 className={`m-0 text-base font-semibold ${danger ? "text-xn-danger" : "text-xn-text"}`}>{title}</h2>
  );
  return (
    <section data-xn-section="" className="mb-8 gap-3 border-0 p-0">
      {actions ? (
        <div data-xn-section-header="" className="items-center">
          {heading}
          <div data-xn-actions="">{actions}</div>
        </div>
      ) : (
        heading
      )}
      {children}
    </section>
  );
}

/** One view beside the Vault's folders, which are a step back on a narrow page. */
export function Pane({
  title,
  onBack,
  actions,
  filters,
  children,
}: {
  title: ReactNode;
  /** Left out while something else ends first. */
  onBack?: () => void;
  actions?: ReactNode;
  /** The active ones have a line of their own, so a narrow page keeps its title. */
  filters?: FilterConfig;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex min-h-14 shrink-0 items-center gap-1 border-b border-xn-border px-2 @xl:px-4">
        {onBack && (
          <IconActionButton
            label={t("hosted.vaultBridge.back")}
            tone="ghost"
            tooltipAlign="start"
            className="@xl:hidden"
            onClick={onBack}
          >
            <ArrowLeft aria-hidden="true" className="rtl:rotate-180" />
          </IconActionButton>
        )}
        <div className="min-w-0 flex-1">
          {typeof title === "string" ? (
            <h2 className="m-0 truncate font-sans text-base font-semibold text-xn-text">{title}</h2>
          ) : (
            title
          )}
        </div>
        {actions}
      </div>
      {filters && <FilterChips config={filters} className="shrink-0 border-b border-xn-border px-4 py-2" />}
      {children}
    </section>
  );
}

/** A folder with the ones it is in, which give way first: the folder's own name says the most. */
export function FolderPath({ path }: { path: string[] }) {
  const { t } = useTranslation();
  const names = path.map((name) => name || t("vault.untitled"));
  const last = names.pop() ?? t("hosted.vaultBridge.topLevel");
  return (
    <span className="flex min-w-0" title={[...names, last].join(" / ")}>
      {names.length > 0 && <span className="min-w-0 shrink-[99] truncate whitespace-pre">{names.join(" / ")} / </span>}
      <span className="min-w-0 truncate">{last}</span>
    </span>
  );
}

/** The part of a pane below its header that scrolls. */
export function PaneBody({ children }: { children: ReactNode }) {
  return <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain p-4">{children}</div>;
}

export function Rows({ children, label }: { children: ReactNode; label?: string }) {
  return (
    <div className="xn-glass-panel px-5">
      <ul data-xn-list="" aria-label={label}>
        {children}
      </ul>
    </div>
  );
}

export function Row({
  icon: Icon,
  title,
  meta,
  status,
  actions,
}: {
  icon?: ComponentType<{ className?: string }>;
  title: ReactNode;
  meta?: ReactNode;
  status?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <li data-xn-row="" className="min-h-14 px-0">
      {Icon && <Icon aria-hidden="true" className="h-5 w-5 shrink-0 text-xn-accent" />}
      <div data-xn-row-main="" className="basis-16">
        <div data-xn-row-title="">{title}</div>
        {meta && <div data-xn-row-meta="">{meta}</div>}
      </div>
      {status && <div className="max-w-1/2 text-end text-sm text-xn-text-secondary">{status}</div>}
      {actions && (
        <div data-xn-row-actions="" className="ms-auto">
          {actions}
        </div>
      )}
    </li>
  );
}

/** Renders the page header and the account inventory, showing loading,
 * unavailable, or stale state honestly. */
export function InventoryView({
  title,
  hideTitle = false,
  children,
}: {
  title: string;
  /** For a page whose content says what it is. */
  hideTitle?: boolean;
  children: (inventory: Inventory) => ReactNode;
}) {
  const { t } = useTranslation();
  const { inventory, at, error } = useHostedSession().account;
  // Stays up while the page may be out of date, without moving the page.
  const stale =
    inventory && error
      ? t("hosted.state.stale", { time: formatDateTime(new Date(at)), reason: errorText(error) })
      : null;
  useEffect(() => {
    if (!stale) return;
    toast.warning(stale, { id: "stale", duration: Infinity });
    return () => void toast.dismiss("stale");
  }, [stale]);
  const header = hideTitle ? <h1 className="sr-only">{title}</h1> : <PageHeader title={title} className="mb-6" />;
  if (!inventory) {
    if (error)
      return (
        <div className={PAGE}>
          {header}
          <Alert role="alert" tone="error">
            {errorText(error)}
          </Alert>
        </div>
      );
    return (
      <div className={PAGE}>
        {header}
        <LoadingSkeleton label={t("common.loading")} rows={3} />
      </div>
    );
  }
  return (
    <div className={PAGE}>
      {header}
      {children(inventory)}
    </div>
  );
}

/** The way forward when no installed app answered. */
export function InstallGuideLink() {
  const { t } = useTranslation();
  return (
    <a
      href={INSTALL_GUIDE_URL}
      target="_blank"
      rel="noopener noreferrer"
      data-xn-link=""
      className="inline-block py-1 text-sm"
    >
      {t("hosted.handoff.installGuide")}
    </a>
  );
}

/** What the app will do; the others only say that it opens elsewhere. */
const HANDOFF_ICON: Partial<Record<HandoffAction, LucideIcon>> = { pair: Plus, restore: RotateCcw };

/** Opens an installed Xenon app for work this site must not do: creating
 * keys, pairing, recovery and restoring content. */
export function HandoffButton({
  action,
  label,
  tone,
  className,
  size,
  preset,
}: {
  action: HandoffAction;
  label: string;
  size?: "icon-sm";
  /** For the restore screen: where it starts. */
  preset?: RestorePreset;
  tone?: "primary";
  className?: string;
}) {
  const Icon = HANDOFF_ICON[action] ?? SquareArrowOutUpRight;
  const { t } = useTranslation();
  const { authorizeClient } = useHostedSession();
  const [busy, setBusy] = useState(false);
  // The app's own window says that it opened. One notice, however often the button is pressed.
  const notify = (message: string, description?: ReactNode) =>
    toast.error(message, { id: "handoff", description, duration: description ? 15_000 : undefined });
  return (
    <IconActionButton
      label={label}
      tone={tone}
      size={size}
      className={className}
      tooltipAlign="end"
      disabled={busy}
      aria-busy={busy || undefined}
      onClick={() => {
        setBusy(true);
        void openInClient(action, authorizeClient, preset)
          .then((result) => {
            if (result === "opened") toast.dismiss("handoff");
            else notify(t(`hosted.handoff.${result}`), result === "unavailable" && <InstallGuideLink />);
          })
          .catch((err: unknown) => notify(errorText(err)))
          .finally(() => setBusy(false));
      }}
    >
      <Icon aria-hidden="true" />
    </IconActionButton>
  );
}

/** Two steps: an address, then the six-digit code sent to it. The address
 * stays in this form's state and is cleared once the code is sent. */
export function EmailCodeForm({
  idPrefix,
  requestLabel,
  request,
  verify,
  focusOnOpen = false,
  hint,
  sent,
  className = "max-w-sm",
  fullWidth = false,
}: {
  idPrefix: string;
  requestLabel: string;
  request: (email: string) => Promise<string>;
  verify: (challenge: string, code: string) => Promise<void>;
  /** For a form the person just opened with a button. */
  focusOnOpen?: boolean;
  /** Who the form is for, under the address. */
  hint?: string;
  /** Replaces the note shown once a code was requested. */
  sent?: string;
  className?: string;
  fullWidth?: boolean;
}) {
  const { t } = useTranslation();
  const [email, setEmail] = useState("");
  const [challenge, setChallenge] = useState<string | null>(null);
  const field = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);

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

  // The step's one field, once the person asked for it.
  useEffect(() => {
    if (challenge || focusOnOpen) field.current?.focus();
  }, [challenge, focusOnOpen]);

  return (
    <form
      data-xn-form=""
      className={className}
      onSubmit={(e) => {
        e.preventDefault();
        const code = String(new FormData(e.currentTarget).get("code")).replace(/\D/g, "");
        void run(async () => {
          if (!challenge) {
            setChallenge(await request(email));
            setEmail("");
          } else {
            await verify(challenge, code);
          }
        });
      }}
    >
      {!challenge ? (
        <div data-xn-field="">
          <Label htmlFor={`${idPrefix}-email`}>{t("hosted.email.address")}</Label>
          <Input
            ref={field}
            id={`${idPrefix}-email`}
            type="email"
            required
            autoComplete="email"
            aria-describedby={hint ? `${idPrefix}-hint` : undefined}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
          {hint && (
            <p id={`${idPrefix}-hint`} className="m-0 text-xs text-xn-text-muted">
              {hint}
            </p>
          )}
        </div>
      ) : (
        <>
          <Alert as="output" tone="info">
            {sent ?? t("hosted.email.sent")}
          </Alert>
          <div data-xn-field="">
            <Label htmlFor={`${idPrefix}-code`}>{t("hosted.email.code")}</Label>
            {/* Uncontrolled: a phone that fills the code need not send an event, and React would then clear it. */}
            <Input
              ref={field}
              id={`${idPrefix}-code`}
              name="code"
              required
              inputMode="numeric"
              pattern="\s*([0-9]\s*){6}"
              autoComplete="one-time-code"
            />
          </div>
        </>
      )}
      <div data-xn-form-actions={fullWidth ? undefined : ""} className={fullWidth ? "flex flex-col gap-2" : undefined}>
        <Button
          type="submit"
          variant="primary"
          disabled={busy}
          aria-busy={busy || undefined}
          className={fullWidth ? "w-full" : undefined}
        >
          {challenge ? t("hosted.email.verify") : requestLabel}
        </Button>
        {challenge && (
          <Button
            type="button"
            variant="ghost"
            disabled={busy}
            className={fullWidth ? "w-full" : undefined}
            onClick={() => setChallenge(null)}
          >
            {t("hosted.email.otherAddress")}
          </Button>
        )}
      </div>
    </form>
  );
}

/** An icon link to another portal page, with a tooltip and accessible name. */
export function LinkIconButton({ to, label, children }: { to: string; label: string; children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button asChild variant="icon-ghost" size="icon-sm">
          <Link to={to as never} aria-label={label}>
            {children}
          </Link>
        </Button>
      </TooltipTrigger>
      <TooltipContent side="top" align="end">
        {label}
      </TooltipContent>
    </Tooltip>
  );
}

/** Reset (erase encrypted data, keep the account) or delete the account. Both
 * need fresh passkey proof and the service's own two-minute confirmation. */
export function EraseRow({ kind }: { kind: "reset" | "delete" }) {
  const { t } = useTranslation();
  const { erase } = useHostedSession();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  return (
    <>
      <Row
        icon={kind === "delete" ? Trash2 : Eraser}
        title={t(`hosted.erase.${kind}`)}
        meta={t(`hosted.erase.${kind}Meta`)}
        actions={
          <IconActionButton
            label={t(`hosted.erase.${kind}Action`)}
            tone="danger"
            size="icon-sm"
            tooltipAlign="end"
            onClick={() => setOpen(true)}
          >
            {kind === "delete" ? <Trash2 aria-hidden="true" /> : <Eraser aria-hidden="true" />}
          </IconActionButton>
        }
      />
      <ConfirmDialog
        open={open}
        title={t(`hosted.erase.${kind}Title`)}
        message={t(`hosted.erase.${kind}Message`)}
        confirmLabel={t(`hosted.erase.${kind}Confirm`)}
        busy={busy}
        onCancel={() => setOpen(false)}
        onConfirm={() => {
          setBusy(true);
          void erase(kind)
            .then(() => {
              setOpen(false);
              if (kind === "reset") toast.success(t("hosted.erase.resetDone"));
            })
            .catch((err: unknown) => toast.error(errorText(err)))
            .finally(() => setBusy(false));
        }}
      />
    </>
  );
}
