import { describe, expect, it } from "vitest";
import { generateAccountKey, toB64 } from "../crypto";
import { hostedDevice } from "../test-support/hosted-browser";
import {
  createKit,
  formatKit,
  openKeyring,
  openKit,
  openLabel,
  parseKit,
  randomSecret,
  sealKeyring,
  sealLabel,
  verifierOf,
} from "./crypto";

const newRoot = () => toB64(generateAccountKey());

describe("the recovery kit", () => {
  const accountId = randomSecret();

  it("opens the account from its saved text, however the code was typed", async () => {
    const root = newRoot();
    const { kitId, code, wire } = await createKit(accountId, root);
    const text = formatKit({ service: "https://accounts.example", accountId, generation: 3, kitId, code });
    const typed = code.toLowerCase().replaceAll("-", " ").replaceAll("0", "o").replaceAll("1", "l");

    const kit = parseKit(text.replace(code, typed).replaceAll("\n", "\r\n"));

    expect(kit).toMatchObject({ service: "https://accounts.example", accountId, generation: 3, kitId });
    expect(await openKit(kit!, wire.wrap)).toBe(root);
  });

  it("opens nothing for another account, another kit or another code", async () => {
    const kit = await createKit(accountId, newRoot());
    const used = { accountId, kitId: kit.kitId, code: kit.code };
    const other = await createKit(accountId, newRoot());

    for (const wrong of [{ accountId: randomSecret() }, { kitId: other.kitId }, { code: other.code }]) {
      await expect(openKit({ ...used, ...wrong }, kit.wire.wrap)).rejects.toThrow();
    }
  });

  it.each(["Service", "Account", "Generation", "Kit", "Code"])("is incomplete without its %s line", async (name) => {
    const { kitId, code } = await createKit(accountId, newRoot());
    const text = formatKit({ service: "https://accounts.example", accountId, generation: 1, kitId, code });

    expect(parseKit(text.replace(new RegExp(`^${name}:.*$`, "m"), ""))).toBeUndefined();
  });
});

it("seals no keyring that has to leave an earlier key out", async () => {
  const [accountId, root] = [randomSecret(), newRoot()];
  const earlier = (count: number) => Array.from({ length: count }, (_, i): [number, string] => [i + 1, newRoot()]);
  const held = earlier(130);

  expect(await openKeyring(await sealKeyring(held, accountId, 131, root), accountId, 131, root)).toEqual(held);
  expect(await sealKeyring(earlier(200), accountId, 201, root)).toBeUndefined();
});

describe("a device label", () => {
  const desk = { name: "Desk", key: "identity-key" };

  it("is readable for its own device and revision only", async () => {
    const device = hostedDevice(newRoot());
    const label = await sealLabel(device, "device-2", desk, 4);

    expect(label.sealed).not.toContain(desk.name);
    expect(await openLabel(device, "device-2", label)).toEqual(desk);
    expect(await openLabel(device, "device-3", label)).toBeUndefined();
    expect(await openLabel(device, "device-2", { ...label, revision: 5 })).toBeUndefined();
  });

  it("stays readable after the keys changed, through the keyring", async () => {
    const [before, after] = [newRoot(), newRoot()];
    const label = await sealLabel(hostedDevice(before), "device-2", desk, 1);
    const sealed = await sealKeyring([[1, before]], "account-1", 2, after);
    const earlier = await openKeyring(sealed, "account-1", 2, after);
    const device = hostedDevice(after, {
      accountKeyVersion: 2,
      hostedKeys: JSON.stringify({ identity: {}, earlier }),
    });

    expect(await openLabel(device, "device-2", label)).toEqual(desk);
    // Never given the earlier key, as after a removal: no name, no error.
    expect(await openLabel(hostedDevice(after, { accountKeyVersion: 2 }), "device-2", label)).toBeUndefined();
    await expect(openKeyring(sealed, "account-1", 3, after)).rejects.toThrow();
  });
});

it("gives the service the SHA-256 of a secret's text as lowercase hex", async () => {
  expect(await verifierOf("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});
