// Build-time configuration of the hosted account portal. Imported by
// vite.config.ts as well as the app, so it has no other imports.

/** One of the managed service's two origins, HTTP actions or functions and
 * subscriptions, or null when the value is not a bare HTTPS origin. Plain HTTP is accepted for loopback development only. */
export function serviceOrigin(raw: string | undefined): string | null {
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return null;
  if (url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== ""))
    return null;
  return url.origin;
}

/** Apple's association file for the one app that may use this site's passkeys
 * and receive its sign-in callback (docs/protocol.md §18.2), or null without an app. */
export function appleAssociation(appId: string | undefined): string | null {
  const app = appId?.trim();
  if (!app) return null;
  if (!/^[A-Z0-9]{10}(\.[A-Za-z0-9-]+)+$/.test(app))
    throw new Error("XENON_APPLE_APP_ID must be one app identifier, <team ID>.<bundle ID>");
  return JSON.stringify({ webcredentials: { apps: [app] } });
}

/** The narrowing policy the hosted build puts in index.html. The site's
 * response header carries the rest of the policy; a browser enforces both, so
 * scripts can reach only this origin and the accounts service. */
export function hostedConnectPolicy(accounts: string, deployment: string): string {
  return `connect-src 'self' ${accounts} ${deployment.replace(/^http/, "ws")}`;
}
