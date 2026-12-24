import { Toaster as Sonner, type ToasterProps } from "sonner";
import { CircleCheckIcon, InfoIcon, Loader2Icon, OctagonXIcon, TriangleAlertIcon } from "lucide-react";
import { useTheme } from "@/theme";

/** Xenon-branded shadcn Sonner toaster synced to the dashboard's dark/light theme. */
export function Toaster({ ...props }: ToasterProps) {
  const theme = useTheme();

  return (
    <Sonner
      theme={theme}
      position="bottom-right"
      className="toaster group"
      icons={{
        success: <CircleCheckIcon className="size-4 text-xn-success" />,
        info: <InfoIcon className="size-4 text-xn-info" />,
        warning: <TriangleAlertIcon className="size-4 text-xn-warning" />,
        error: <OctagonXIcon className="size-4 text-xn-danger" />,
        loading: <Loader2Icon className="size-4 animate-spin text-xn-accent motion-reduce:animate-none" />,
      }}
      toastOptions={{
        classNames: {
          toast:
            "cn-toast rounded-xn-lg border border-xn-border bg-popover/95 text-xn-text shadow-[var(--xn-shadow-inset-highlight),var(--xn-shadow-lg)] backdrop-blur-xl",
          description: "text-xn-text-secondary",
        },
      }}
      {...props}
    />
  );
}
