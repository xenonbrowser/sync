import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { Slot } from "radix-ui";
import { cn } from "@/lib/utils";
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip";

const PRIMARY_STYLE = [
  "rounded-xn-pill border border-transparent text-xn-accent-text font-semibold",
  "[background-image:linear-gradient(135deg,var(--xn-color-accent-hover)_0%,var(--xn-color-accent)_100%)]",
  "shadow-[var(--xn-shadow-inset-highlight),var(--xn-shadow-glow),var(--xn-shadow-xs)]",
  "hover:-translate-y-px",
].join(" ");

const SECONDARY_STYLE = [
  "rounded-xn-pill border border-xn-border bg-xn-surface-glass text-xn-text backdrop-blur-md",
  "shadow-[var(--xn-shadow-inset-highlight),var(--xn-shadow-xs)]",
  "hover:border-xn-border-strong hover:bg-xn-surface-raised",
].join(" ");

const DANGER_STYLE = [
  "rounded-xn-pill border border-xn-danger-border bg-xn-danger-bg text-xn-danger",
  "hover:border-xn-danger hover:bg-xn-danger-bg/90",
].join(" ");

const buttonVariants = cva(
  [
    "group/button inline-flex shrink-0 items-center justify-center gap-2 whitespace-nowrap font-medium select-none",
    "transition-[background-color,border-color,color,box-shadow,transform] duration-150 active:scale-[0.98]",
    "focus-visible:outline-2 focus-visible:outline-transparent focus-visible:shadow-[var(--xn-focus-ring)]",
    "disabled:pointer-events-none disabled:opacity-50 cursor-pointer",
    "motion-reduce:transition-none motion-reduce:transform-none",
  ].join(" "),
  {
    variants: {
      variant: {
        default: PRIMARY_STYLE,
        primary: PRIMARY_STYLE,
        secondary: SECONDARY_STYLE,
        outline: SECONDARY_STYLE,
        ghost: [
          "rounded-xn-md border border-transparent bg-transparent text-xn-text-secondary",
          "hover:bg-xn-accent-subtle hover:text-xn-text",
        ].join(" "),
        danger: DANGER_STYLE,
        destructive: DANGER_STYLE,
        link: "text-xn-link underline-offset-4 hover:underline",
        "icon-ghost": [
          "rounded-xn-md border border-transparent bg-transparent text-xn-text-secondary",
          "hover:bg-xn-accent-subtle hover:text-xn-text",
        ].join(" "),
        "icon-subtle": [
          "rounded-xn-md border border-xn-border bg-xn-surface-glass text-xn-text-secondary backdrop-blur-md",
          "shadow-[var(--xn-shadow-inset-highlight)]",
          "hover:border-xn-border-strong hover:bg-xn-surface-raised hover:text-xn-text",
        ].join(" "),
        "icon-danger": [
          "rounded-xn-md border border-transparent bg-transparent text-xn-text-muted",
          "hover:border-xn-danger-border hover:bg-xn-danger-bg hover:text-xn-danger",
        ].join(" "),
        "icon-primary": PRIMARY_STYLE.replace("rounded-xn-pill", "rounded-xn-md"),
      },
      size: {
        default: "min-h-10 px-5 py-2 text-sm [@media(pointer:coarse)]:min-h-11",
        sm: "min-h-9 px-3.5 py-1.5 text-xs [@media(pointer:coarse)]:min-h-11",
        lg: "min-h-11 px-6 py-2.5 text-sm",
        icon: "h-9 w-9 p-0 [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11 [&_svg]:h-4 [&_svg]:w-4",
        "icon-sm": "h-8 w-8 p-0 [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11 [&_svg]:h-4 [&_svg]:w-4",
      },
    },
    defaultVariants: {
      variant: "secondary",
      size: "default",
    },
  },
);

export interface ButtonProps extends React.ComponentProps<"button">, VariantProps<typeof buttonVariants> {
  asChild?: boolean;
}

function Button({ className, variant, size, asChild = false, type = "button", ...props }: ButtonProps) {
  const Comp = asChild ? Slot.Root : "button";
  return (
    <Comp
      data-slot="button"
      data-variant={variant}
      data-size={size}
      type={asChild ? undefined : type}
      className={cn(buttonVariants({ variant, size }), className)}
      {...props}
    />
  );
}

export interface IconActionButtonProps extends Omit<ButtonProps, "variant" | "size" | "children" | "asChild"> {
  label: string;
  tone?: "ghost" | "subtle" | "danger" | "primary";
  size?: "icon" | "icon-sm";
  tooltipSide?: "top" | "bottom" | "left" | "right";
  tooltipAlign?: "start" | "center" | "end";
  tooltipExtra?: React.ReactNode;
  children: React.ReactNode;
}

/** Icon-only button paired with a portaled Radix tooltip that never clips inside scroll panes. */
function IconActionButton({
  label,
  tone = "subtle",
  size = "icon",
  tooltipSide = "top",
  tooltipAlign = "center",
  tooltipExtra,
  children,
  ...props
}: IconActionButtonProps) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button variant={`icon-${tone}`} size={size} aria-label={label} {...props}>
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent
        side={tooltipSide}
        align={tooltipAlign}
        className={tooltipExtra ? "flex items-center gap-2" : undefined}
      >
        <span>{label}</span>
        {tooltipExtra}
      </TooltipContent>
    </Tooltip>
  );
}

export { Button, buttonVariants, IconActionButton };
