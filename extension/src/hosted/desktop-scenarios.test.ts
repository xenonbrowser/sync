import { describe, expect, it } from "vitest";
import { buildOperationAad, encryptPayload } from "../crypto";
import { ROOTS, type FakeBrowser } from "../test-support/fake-browser";
import { hostedAccount, type HostedClient } from "../test-support/hosted-service";
import { uuidv7 } from "../util/uuid";
import fixture from "./fixtures/desktop-v1.json";

// The scenarios every desktop client of a Xenon Account shares: two devices
// write the log as given, through the real hosted functions, and a browser of
// each kind takes it in.

const OBJECTS = { bookmark: "bookmark", folder: "bookmarkFolder", tab: "tab", window: "window", tabGroup: "tabGroup" };
type Kind = keyof typeof OBJECTS;
type Step = { by: string; at: number; do: string; to?: Record<string, unknown> } & Partial<Record<Kind, string>>;
interface Scenario {
  name: string;
  local?: { bar?: string[]; other?: string[] };
  log: Step[];
  preview?: object;
  later?: Step[];
  expect: { bar?: string[]; other?: string[]; open?: string[]; elsewhere?: object[] };
}

/** Adds an outline's bookmarks. A path means the last folder made under it. */
function grow({ bookmarks }: FakeBrowser, root: string, outline: string[]) {
  const folders = new Map([["", root]]);
  for (const line of outline) {
    const [, path, url] = /^(.*?)\/?(?: (\S+))?$/.exec(line)!;
    const names = path.split("/");
    const title = names.pop()!;
    const id = bookmarks.add(folders.get(names.join("/"))!, title, url);
    if (!url) folders.set(path, id);
  }
}

const deviceOf = (client: HostedClient) => client.use(async ({ db }) => (await db.getDevice())!);

/** Devices "a" and "b", in the order of their IDs, that write what they are told. */
async function writersOf(clients: HostedClient[]) {
  const ids = new Map([
    ["bar", "00000000-0000-7000-8000-000000000001"],
    ["other", "00000000-0000-7000-8000-000000000002"],
  ]);
  const idOf = (name: string) => ids.get(name) ?? ids.set(name, uuidv7()).get(name)!;
  const byId = await Promise.all(clients.map(async (client) => ({ client, device: await deviceOf(client) })));
  byId.sort((x, y) => (x.device.deviceId < y.device.deviceId ? -1 : 1));
  const writers = new Map(byId.map((writer, i) => ["ab"[i], { ...writer, sequence: 0 }]));
  for (const { client } of byId)
    await client.use(({ vault }) =>
      vault.callAsDevice("mutation", "sync:select", { collections: ["bookmarks", "tabs"] }),
    );

  async function write(steps: Step[]) {
    for (const step of steps) {
      const writer = writers.get(step.by)!;
      const kind = (Object.keys(OBJECTS) as Kind[]).find((k) => step[k])!;
      const objectType = OBJECTS[kind];
      const objectId = idOf(step[kind]!);
      const payload = Object.fromEntries(
        Object.entries(step.to ?? {}).map(([field, value]) => [
          field,
          /^parent$|ObjectId$/.test(field) ? idOf(value as string) : value,
        ]),
      );
      const { accountKey, accountKeyVersion } = writer.device;
      const aad = buildOperationAad(objectType, objectId, step.do);
      const operation = {
        operationId: uuidv7(),
        deviceSequence: ++writer.sequence,
        lamportTimestamp: step.at,
        objectType,
        objectId,
        operationType: step.do,
        encryptionVersion: 1,
        payload: await encryptPayload(payload, accountKey, accountKeyVersion, aad),
      };
      const reply = await writer.client.use(({ vault }) =>
        vault.callAsDevice<{ rejected: object[] }>("mutation", "sync:append", { operations: [operation] }),
      );
      expect(reply.rejected).toEqual([]);
    }
  }
  const nameOf = (deviceId: string) => [...writers].find(([, { device }]) => device.deviceId === deviceId)?.[0];
  return { write, nameOf };
}

describe.each(["chromium", "firefox"] as const)("a %s browser", (kind) => {
  it.each(fixture.scenarios as Scenario[])("$name", async (scenario) => {
    const account = await hostedAccount();
    const first = await account.first("First");
    const { write, nameOf } = await writersOf([first, await account.join(first, "Second")]);
    await write(scenario.log);
    const reader = await account.join(first, "Reader", kind, (fake) => {
      grow(fake, ROOTS[kind].bar, scenario.local?.bar ?? []);
      grow(fake, ROOTS[kind].other, scenario.local?.other ?? []);
    });
    if (scenario.preview)
      expect(await reader.send({ type: "PREVIEW_COLLECTIONS" })).toMatchObject({ bookmarks: scenario.preview });

    await reader.choose({ bookmarks: true, tabs: true, tabGroups: true });
    await account.converge(reader);
    await write(scenario.later ?? []);
    await account.converge(reader);

    const { bar, other, open, elsewhere } = scenario.expect;
    const { fake } = reader;
    if (bar) expect(fake.outline(fake.bar)).toEqual(bar);
    if (other) expect(fake.outline(fake.other)).toEqual(other);
    if (open) expect(fake.tabUrls()).toEqual(open);
    if (elsewhere) {
      const [tabs, groups] = await reader.use(({ db }) =>
        Promise.all([db.getPendingTabRestores(), db.getActiveRemoteObjectsByType("tabGroup")]),
      );
      const titles = new Map(groups.map(({ objectId, payload }) => [objectId, (payload as { title?: string }).title]));
      const seen = tabs.map(({ originDeviceId, payload }) => ({
        by: nameOf(originDeviceId),
        url: payload.url,
        ...(payload.groupObjectId && { group: titles.get(payload.groupObjectId) }),
      }));
      expect(seen.sort((x, y) => x.url.localeCompare(y.url))).toEqual(elsewhere);
    }
  });
});
