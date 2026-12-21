/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as access from "../access.js";
import type * as accounts from "../accounts.js";
import type * as archive from "../archive.js";
import type * as auth from "../auth.js";
import type * as crons from "../crons.js";
import type * as email from "../email.js";
import type * as http from "../http.js";
import type * as live from "../live.js";
import type * as metrics from "../metrics.js";
import type * as points from "../points.js";
import type * as policy from "../policy.js";
import type * as recovery from "../recovery.js";
import type * as sync from "../sync.js";
import type * as vault from "../vault.js";
import type * as version from "../version.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";
import type { ComponentApi as AuthComponentApi } from "@convex-dev/auth/_generated/component.js";
import type { ComponentApi as AuthAppleComponentApi } from "@convex-dev/auth/components/apple/_generated/component.js";
import type { ComponentApi as AuthGithubComponentApi } from "@convex-dev/auth/components/github/_generated/component.js";
import type { ComponentApi as AuthGoogleComponentApi } from "@convex-dev/auth/components/google/_generated/component.js";
import type { ComponentApi as AuthPasskeyComponentApi } from "@convex-dev/auth/components/passkey/_generated/component.js";

declare const fullApi: ApiFromModules<{
  access: typeof access;
  accounts: typeof accounts;
  archive: typeof archive;
  auth: typeof auth;
  crons: typeof crons;
  email: typeof email;
  http: typeof http;
  live: typeof live;
  metrics: typeof metrics;
  points: typeof points;
  policy: typeof policy;
  recovery: typeof recovery;
  sync: typeof sync;
  vault: typeof vault;
  version: typeof version;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {
  auth: AuthComponentApi<"auth">;
  authPasskey: AuthPasskeyComponentApi<"authPasskey">;
  authApple: AuthAppleComponentApi<"authApple">;
  authGoogle: AuthGoogleComponentApi<"authGoogle">;
  authGithub: AuthGithubComponentApi<"authGithub">;
};
