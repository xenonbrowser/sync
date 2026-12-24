import * as React from "react";
import { useTranslation } from "react-i18next";
import { Eye, EyeOff, Search, X } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * For a field that is no login. Password managers fill one that merely looks
 * like it, such as "Name", and heed their own attributes over `autocomplete="off"`.
 */
export const NOT_A_LOGIN = {
  autoComplete: "off",
  "data-1p-ignore": "true",
  "data-bwignore": "true",
  "data-lpignore": "true",
  "data-protonpass-ignore": "true",
  "data-form-type": "other",
} as const;

export interface InputProps extends React.ComponentProps<"input"> {
  variant?: "default" | "code";
}

/** Password managers leave it alone unless `autoComplete` names what it is for. */
function Input({ className, variant = "default", type = "text", autoComplete = "off", ...props }: InputProps) {
  return (
    <input
      type={type}
      {...(autoComplete === "off" ? NOT_A_LOGIN : { autoComplete })}
      className={cn(
        "flex w-full min-w-0 rounded-xn-md border border-xn-border bg-xn-surface-glass px-3.5 py-2 text-sm text-xn-text backdrop-blur-md",
        "min-h-11 shadow-[var(--xn-shadow-inset-highlight),var(--xn-shadow-xs)]",
        "placeholder:text-xn-text-muted",
        "transition-[border-color,background-color,box-shadow] duration-150 motion-reduce:transition-none",
        "hover:border-xn-border-strong focus-visible:border-[var(--xn-focus-color)] focus-visible:outline-2 focus-visible:outline-transparent focus-visible:shadow-[var(--xn-focus-ring)]",
        "aria-[invalid=true]:border-xn-danger aria-[invalid=true]:border-s-[3px] aria-[invalid=true]:bg-xn-danger-bg",
        "disabled:cursor-not-allowed disabled:bg-xn-surface-subtle disabled:opacity-60",
        "read-only:bg-xn-surface-subtle",
        variant === "code" && "font-mono text-base tracking-wider [direction:ltr] [font-variant-numeric:tabular-nums]",
        className,
      )}
      {...props}
    />
  );
}

export interface SearchInputProps extends Omit<InputProps, "type"> {
  onClear?: () => void;
  clearLabel?: string;
}

/** Search input with leading Lucide Search icon and optional inline clear button. */
function SearchInput({ className, value, onClear, clearLabel, ...props }: SearchInputProps) {
  const { t } = useTranslation();
  const resolvedClearLabel = clearLabel ?? t("common.clear");
  const hasValue = typeof value === "string" ? value.length > 0 : Boolean(value);
  return (
    <div className={cn("relative flex min-w-0 items-center", className)}>
      <Search aria-hidden="true" className="pointer-events-none absolute start-3.5 z-10 h-4 w-4 text-xn-text-muted" />
      <Input
        type="search"
        value={value}
        className={cn("ps-10 [&::-webkit-search-cancel-button]:hidden", hasValue && onClear && "pe-10")}
        {...props}
      />
      {hasValue && onClear && (
        <button
          type="button"
          onClick={onClear}
          aria-label={resolvedClearLabel}
          className="absolute end-1.5 inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-xn-sm text-xn-text-muted transition-colors hover:bg-xn-accent-subtle hover:text-xn-text focus-visible:outline-2 focus-visible:outline-transparent focus-visible:shadow-[var(--xn-focus-ring)] [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11"
        >
          <X aria-hidden="true" className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  );
}

export interface PasswordInputProps extends Omit<InputProps, "type" | "autoComplete"> {
  autoComplete: "current-password" | "new-password";
}

/** Tells a password manager which login a form with only a password belongs to. */
function LoginOfForm({ email }: { email: string | undefined }) {
  return <input type="text" autoComplete="username" value={email ?? ""} readOnly hidden />;
}

/** Password input with accessible show/hide eye toggle button. */
function PasswordInput({ className, ...props }: PasswordInputProps) {
  const { t } = useTranslation();
  const [shown, setShown] = React.useState(false);

  return (
    <div className={cn("relative flex min-w-0 items-center", className)}>
      <Input type={shown ? "text" : "password"} className="pe-11" {...props} />
      <button
        type="button"
        onClick={() => setShown((v) => !v)}
        aria-label={shown ? t("common.hidePassword") : t("common.showPassword")}
        aria-pressed={shown}
        className="absolute end-1.5 inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-xn-sm text-xn-text-muted transition-colors hover:bg-xn-accent-subtle hover:text-xn-text focus-visible:outline-2 focus-visible:outline-transparent focus-visible:shadow-[var(--xn-focus-ring)] [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11"
      >
        {shown ? <EyeOff aria-hidden="true" className="h-4 w-4" /> : <Eye aria-hidden="true" className="h-4 w-4" />}
      </button>
    </div>
  );
}

export { Input, LoginOfForm, PasswordInput, SearchInput };
