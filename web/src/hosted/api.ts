// Client for the managed account service (docs/protocol.md §18.2). It speaks
// only the management paths a web session may use: no vault, pairing or
// recovery call, so this site never receives a wrap, grant or key. The bearer
// token travels in the Authorization header only, never in a URL, and nothing
// here logs a request or reply.
import { z } from "zod";
import { LocalizedError } from "@/i18n/localized-error";
import { serviceOrigin } from "./origin";

const BASE = "/api/xenon/v1/accounts/";

export const OAUTH_PROVIDERS = ["apple", "google", "github"] as const;
export type OAuthProvider = (typeof OAUTH_PROVIDERS)[number];
export type AuthMethod = "passkey" | OAuthProvider | "email";

export const isStrongMethod = (method: AuthMethod): boolean => method !== "email";

export type AccountPath =
  | "begin"
  | "finish"
  | "logout"
  | "renew"
  | "email/begin"
  | "email/finish"
  | "email/remove"
  | "passkeys/begin"
  | "passkeys/remove"
  | "oauth/begin"
  | "oauth/finish"
  | "oauth/remove"
  | "handoff/begin"
  | "devices/revoke"
  | "reset/begin"
  | "reset/finish"
  | "delete/begin"
  | "delete/finish";

/** Codes the service answers with, plus `offline` when it could not be reached. */
const CODES = [
  "denied",
  "closed",
  "capacity",
  "limited",
  "conflict",
  "unavailable",
  "last",
  "passkey_limit",
  "erasing",
  "offline",
] as const;
export type AccountErrorCode = (typeof CODES)[number];

export class AccountError extends LocalizedError {
  constructor(
    public readonly code: AccountErrorCode,
    public readonly status: number,
  ) {
    super(`hosted.errors.${code}`);
  }
}

function errorCode(status: number, body: unknown): AccountErrorCode {
  const named = (body as { error?: unknown } | null)?.error;
  if (typeof named === "string" && (CODES as readonly string[]).includes(named)) return named as AccountErrorCode;
  if (status === 401) return "denied";
  if (status === 403) return "closed";
  if (status === 429) return "limited";
  if (status === 409) return "conflict";
  return "unavailable";
}

export interface AccountClient {
  post<T = unknown>(path: AccountPath, body: Record<string, unknown>, token?: string): Promise<T>;
  /** Which optional sign-in methods this deployment has configured. */
  methods(): Promise<SignInMethods>;
}

export function createAccountClient(origin: string | null = serviceOrigin(import.meta.env.VITE_XENON_ACCOUNTS_URL)) {
  async function send(path: string, init: RequestInit): Promise<unknown> {
    if (!origin) throw new AccountError("unavailable", 0);
    let response: Response;
    try {
      response = await fetch(origin + BASE + path, {
        ...init,
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        referrerPolicy: "no-referrer",
      });
    } catch {
      throw new AccountError("offline", 0);
    }
    const reply: unknown = await response.json().catch(() => null);
    if (!response.ok) throw new AccountError(errorCode(response.status, reply), response.status);
    return reply;
  }
  return {
    post: async <T = unknown>(path: AccountPath, body: Record<string, unknown>, token?: string) =>
      (await send(path, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(token && { Authorization: `Bearer ${token}` }) },
        body: JSON.stringify(body),
      })) as T,
    methods: async () => methodsSchema.parse(await send("methods", { method: "GET" })),
  } satisfies AccountClient;
}

export const methodsSchema = z.object({ email: z.boolean(), providers: z.array(z.enum(OAUTH_PROVIDERS)) });
export type SignInMethods = z.infer<typeof methodsSchema>;

export const sessionSchema = z.object({
  accountId: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  token: z.string().min(1),
  expiresAt: z.number(),
  /** From when the service renews this session; absent when it will not. */
  renewAt: z.number().optional(),
  method: z.enum(["passkey", "apple", "google", "github", "email"]).optional(),
  scope: z.literal("manage"),
});

/** The service's account inventory: what the portal shows and exports. It arrives over the live connection (live.ts). */
export const inventorySchema = z.object({
  accountId: z.string(),
  devices: z.number(),
  enrolled: z.array(z.string()),
  /** What each enrolled device is doing, in the same order. */
  activity: z.array(
    z.object({
      online: z.boolean(),
      sync: z.enum(["off", "behind", "current"]),
      sentAt: z.number().nullable(),
      seenAt: z.number().nullable(),
    }),
  ),
  vault: z.enum(["empty", "ready", "rotate", "erasing"]),
  kit: z.enum(["none", "unconfirmed", "confirmed"]),
  deviceLimit: z.number(),
  remainingBytes: z.number(),
  restorePoints: z.number(),
  lastPoint: z.object({ createdAt: z.number(), bookmarkCount: z.number() }).nullable(),
  remainingPointBytes: z.number(),
  email: z.boolean(),
  passkeys: z.array(z.object({ id: z.string(), createdAt: z.number() })),
  providers: z.array(z.enum(OAUTH_PROVIDERS)).default([]),
});
export type Inventory = z.infer<typeof inventorySchema>;

export const oauthBeginSchema = z.object({ redirect: z.string().url(), state: z.string().min(1) });
export const challengeSchema = z.object({ challenge: z.string(), expiresAt: z.number() });
export const confirmationSchema = z.object({ confirmation: z.string(), expiresAt: z.number() });
