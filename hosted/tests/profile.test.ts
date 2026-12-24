import { beforeEach, expect, test, vi } from "vitest";
import { api } from "../convex/_generated/api";
import { as, backend, device, ok, post, rp, signup, type Backend } from "./backend";

beforeEach(() => {
  vi.stubEnv("XENON_RP_ID", rp);
  vi.stubEnv("XENON_REGISTRATION", "true");
  vi.useFakeTimers();
});

const jpeg = (size = 200, start = [0xff, 0xd8, 0xff]) => {
  const bytes = new Uint8Array(size);
  bytes.set(start);
  return bytes.buffer;
};
const set = (t: Backend, accountId: string, change: { name?: string | null; image?: ArrayBuffer | null }) =>
  t.mutation(api.profile.set, { accountId, ...change });

test("a session changes the name and the picture apart, and every device of the account shows both", async () => {
  const t = backend();
  const { accountId, token } = await signup(t);
  const [session, phone] = [await as(t, token), await device(t, accountId)];
  let expected: { name: string | null; image: ArrayBuffer | null } = { name: null, image: null };
  const steps = [{}, { name: "Work 🐙" }, { image: jpeg(65_536) }, { name: null }, { name: "x".repeat(40) }];
  for (const change of [...steps, { image: null }]) {
    expect(await set(session, accountId, change)).toBe("saved");
    expected = { ...expected, ...change };
    expect(await session.query(api.profile.mine, { accountId })).toEqual(expected);
    expect(await t.query(api.profile.forDevice, phone)).toEqual(expected);
  }
});

test("the profile is out of reach for another account and refuses anything but a short name and a small JPEG", async () => {
  const t = backend();
  const { accountId, token } = await signup(t);
  const stranger = await as(t, (await signup(t)).token);
  const session = await as(t, token);
  const kept = { name: "Work", image: jpeg() };
  await set(session, accountId, kept);
  for (const caller of [stranger, t]) {
    expect(await caller.query(api.profile.mine, { accountId })).toBeNull();
    expect(await set(caller, accountId, { name: null, image: null })).toBe("denied");
  }
  expect(await t.query(api.profile.forDevice, { ...(await device(t, accountId)), token: "x".repeat(43) })).toBeNull();
  for (const image of [jpeg(65_537), jpeg(200, [0x3c, 0x73, 0x76]), new ArrayBuffer(0)])
    expect(await set(session, accountId, { image })).toBe("invalid");
  for (const name of ["", " Work", "a\nb", "a\u202eb", "x".repeat(41)])
    expect(await set(session, accountId, { name })).toBe("invalid");
  expect(await session.query(api.profile.mine, { accountId })).toEqual(kept);
});

test("starting over erases the profile at once", async () => {
  const t = backend();
  const { accountId, token } = await signup(t);
  await set(await as(t, token), accountId, { name: "Work", image: jpeg() });
  const { confirmation } = await ok(post(t, "reset/begin", { accountId }, token));
  await ok(post(t, "reset/finish", { accountId, confirmation }, token));
  expect(await t.run(({ db }) => db.query("profiles").first())).toBeNull();
});
