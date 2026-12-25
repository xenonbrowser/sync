import { createRootRoute, createRoute, createRouter, Navigate, Outlet } from "@tanstack/react-router";
import Layout from "@/components/Layout";
import { RouteErrorFallback } from "@/components/RouteErrorBoundary";
import { Toaster } from "@/components/ui/sonner";
import { routerBasename } from "@/design";
import Account from "./pages/Account";
import Backups from "./pages/Backups";
import Devices from "./pages/Devices";
import Overview from "./pages/Overview";
import Privacy from "./pages/Privacy";
import Security from "./pages/Security";
import SignIn, { FinishingSignIn, ReturnToApp } from "./pages/SignIn";
import HostedVault from "./pages/Vault";
import { APP_CALLBACK_PATH } from "./oauth";
import { useHostedSession } from "./session";

const rootRoute = createRootRoute({
  component: function HostedRoot() {
    return (
      <>
        <Outlet />
        <Toaster />
      </>
    );
  },
  errorComponent: RouteErrorFallback,
});

const signInRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/sign-in",
  component: function SignInRoute() {
    const { session, known } = useHostedSession();
    return session && known ? <Navigate to="/" replace /> : <SignIn />;
  },
});

const appCallbackRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: APP_CALLBACK_PATH,
  component: ReturnToApp,
});

const accountRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: "_account",
  component: function AccountLayout() {
    const { session, known } = useHostedSession();
    if (!session) return <Navigate to={"/sign-in" as never} replace />;
    // Only a refresh before the account first arrived finds nothing to start from.
    return known ? <Layout /> : <FinishingSignIn />;
  },
});

const page = (path: string, component: () => React.ReactNode) =>
  createRoute({ getParentRoute: () => accountRoute, path, component });

const routeTree = rootRoute.addChildren([
  signInRoute,
  appCallbackRoute,
  accountRoute.addChildren([
    page("/", Overview),
    page("/vault", HostedVault),
    page("/devices", Devices),
    page("/account", Account),
    page("/security", Security),
    page("/backups", Backups),
    page("/privacy", Privacy),
  ]),
]);

export function createHostedRouter() {
  return createRouter({
    routeTree,
    basepath: routerBasename(),
    defaultErrorComponent: RouteErrorFallback,
  });
}
