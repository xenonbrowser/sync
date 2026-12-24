import { v } from "convex/values";
import { mutation, query, type DatabaseReader } from "./_generated/server";
import { authenticate, caller, limited, throttle } from "./access";
import { proof } from "./schema";

// The account's name and picture (protocol §18.2). The service can read both, so they show wherever the account does,
// with the vault locked too. The portal crops, scales and re-encodes a picture; nothing here is ever served at a URL.
const pictureBytes = 64 * 1024;
const nameLength = 40;

const profileOf = (db: DatabaseReader, accountId: string) =>
  db
    .query("profiles")
    .withIndex("by_account", (q) => q.eq("accountId", accountId))
    .unique();

const profile = v.object({ name: v.union(v.string(), v.null()), image: v.union(v.bytes(), v.null()) });

async function shown(db: DatabaseReader, accountId: string) {
  const row = await profileOf(db, accountId);
  return { name: row?.name ?? null, image: row?.image ?? null };
}

export const mine = query({
  args: { accountId: v.string() },
  returns: v.union(v.null(), profile),
  handler: async (ctx, { accountId }) => ((await caller(ctx, accountId)) ? shown(ctx.db, accountId) : null),
});

export const forDevice = query({
  args: proof,
  returns: v.union(v.null(), profile),
  handler: async ({ db }, args) => ((await authenticate(db, args)) ? shown(db, args.accountId) : null),
});

function isJpeg(bytes: ArrayBuffer) {
  const [a, b, c] = new Uint8Array(bytes, 0, Math.min(3, bytes.byteLength));
  return a === 0xff && b === 0xd8 && c === 0xff;
}

// One line of text: no control characters, and none that reverse the text around the name.
const isName = (name: string) =>
  name === name.trim() &&
  name.length > 0 &&
  name.length <= nameLength &&
  !/[\p{Cc}\u2028-\u202e\u2066-\u2069]/u.test(name);

// Changes what is given; null removes it.
export const set = mutation({
  args: {
    accountId: v.string(),
    name: v.optional(v.union(v.string(), v.null())),
    image: v.optional(v.union(v.bytes(), v.null())),
  },
  returns: v.union(v.literal("saved"), v.literal("denied"), v.literal("invalid"), limited),
  handler: async (ctx, { accountId, name, image }) => {
    const account = await caller(ctx, accountId);
    if (!account) return "denied" as const;
    if ((name && !isName(name)) || name === "") return "invalid" as const;
    if (image && (image.byteLength > pictureBytes || !isJpeg(image))) return "invalid" as const;
    const refused = await throttle(ctx.db, account);
    if (refused) return refused;
    const change = {
      ...(name !== undefined && { name: name ?? undefined }),
      ...(image !== undefined && { image: image ?? undefined }),
    };
    const old = await profileOf(ctx.db, accountId);
    if (old) await ctx.db.patch(old._id, change);
    else await ctx.db.insert("profiles", { accountId, ...change });
    return "saved" as const;
  },
});
