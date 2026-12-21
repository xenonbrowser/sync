import { useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { Direction } from "radix-ui";
import { useTranslation } from "react-i18next";
import { ShellProvider } from "@/components/shell";
import { TooltipProvider } from "@/components/ui/tooltip";
import { createHostedRouter } from "./router";
import { HostedSessionProvider } from "./session";
import { hostedShell } from "./shell";
import { HostedVaultProvider } from "./vault";

/** The account portal's provider stack. */
export default function HostedApp() {
  const { i18n } = useTranslation();
  const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { staleTime: 10_000 } } }));
  const [router] = useState(() => createHostedRouter());
  return (
    <Direction.Provider dir={i18n.dir() === "rtl" ? "rtl" : "ltr"}>
      <QueryClientProvider client={queryClient}>
        <HostedSessionProvider>
          <HostedVaultProvider>
            <ShellProvider value={hostedShell}>
              <TooltipProvider delayDuration={250}>
                <RouterProvider router={router} />
              </TooltipProvider>
            </ShellProvider>
          </HostedVaultProvider>
        </HostedSessionProvider>
      </QueryClientProvider>
    </Direction.Provider>
  );
}
