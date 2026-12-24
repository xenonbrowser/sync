import * as React from "react";
import { Checkbox as CheckboxPrimitive } from "radix-ui";
import { Check, Minus } from "lucide-react";
import { cn } from "@/lib/utils";

function Checkbox({ className, ...props }: React.ComponentProps<typeof CheckboxPrimitive.Root>) {
  return (
    <CheckboxPrimitive.Root
      className={cn(
        "peer relative inline-flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-xn-xs border border-xn-border-strong bg-xn-surface-glass text-xn-accent-text backdrop-blur-sm",
        "transition-[background-color,border-color,box-shadow] duration-150 motion-reduce:transition-none",
        "hover:border-xn-accent data-[state=checked]:border-xn-accent data-[state=checked]:bg-xn-accent data-[state=checked]:shadow-[var(--xn-shadow-glow)]",
        "data-[state=indeterminate]:border-xn-accent data-[state=indeterminate]:bg-xn-accent",
        "focus-visible:outline-2 focus-visible:outline-transparent focus-visible:shadow-[var(--xn-focus-ring)]",
        "disabled:cursor-not-allowed disabled:opacity-50",
        "before:absolute before:inset-[-13px] before:content-[''] [@media(pointer:fine)]:before:hidden",
        className,
      )}
      {...props}
    >
      <CheckboxPrimitive.Indicator className="flex items-center justify-center text-current [&_svg]:h-3.5 [&_svg]:w-3.5 [&_svg]:stroke-[2.75]">
        {props.checked === "indeterminate" ? <Minus aria-hidden="true" /> : <Check aria-hidden="true" />}
      </CheckboxPrimitive.Indicator>
    </CheckboxPrimitive.Root>
  );
}

export { Checkbox };
