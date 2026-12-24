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
import type * as health from "../health.js";
import type * as http from "../http.js";
import type * as live from "../live.js";
import type * as message from "../message.js";
import type * as metrics from "../metrics.js";
import type * as points from "../points.js";
import type * as policy from "../policy.js";
import type * as profile from "../profile.js";
import type * as recovery from "../recovery.js";
import type * as sync from "../sync.js";
import type * as vault from "../vault.js";
import type * as version from "../version.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  access: typeof access;
  accounts: typeof accounts;
  archive: typeof archive;
  auth: typeof auth;
  crons: typeof crons;
  email: typeof email;
  health: typeof health;
  http: typeof http;
  live: typeof live;
  message: typeof message;
  metrics: typeof metrics;
  points: typeof points;
  policy: typeof policy;
  profile: typeof profile;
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
  auth: import("@convex-dev/auth/_generated/component.js").ComponentApi<"auth">;
  authPasskey: import("@convex-dev/auth/components/passkey/_generated/component.js").ComponentApi<"authPasskey">;
  authApple: import("@convex-dev/auth/components/apple/_generated/component.js").ComponentApi<"authApple">;
  authGoogle: import("@convex-dev/auth/components/google/_generated/component.js").ComponentApi<"authGoogle">;
  authGithub: import("@convex-dev/auth/components/github/_generated/component.js").ComponentApi<"authGithub">;
};
