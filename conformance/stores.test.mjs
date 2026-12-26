// The scripts of .github/workflows/extension-stores.yml, run as the workflow has them against recorded answers of the
// stores, and what release.yml lets them do: node --test conformance/
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { root, run, sandbox, under, workflow } from "./workflows.mjs";

const VERSION = "1.3.0";
const SHA = "0123456789abcdef0123456789abcdef01234567";
const CHROME_ID = "abcdefghijklmnopabcdefghijklmnop";
const GUID = "sync@xenonbrowser.com";
const PACKAGE = (name) => `xenon-sync-extension-${name}-${VERSION}.zip`;
const MANIFEST = `xenon-sync-extension-${VERSION}.json`;

// --- The workflow's scripts ---

const yaml = readFileSync(join(root, ".github/workflows/extension-stores.yml"), "utf8");
/** The script of the first step called `name` in or after `job`. */
function script(job, name) {
  const lines = yaml.slice(yaml.indexOf(`\n  ${job}:\n`)).split("\n");
  const step = lines.findIndex((line) => line.trim() === `- name: ${name}` || line.trim() === `name: ${name}`);
  const start = lines.findIndex((line, i) => i > step && line.trim() === "run: |") + 1;
  assert.ok(step >= 0 && start > step, `no script ${name} in ${job}`);
  const length = lines.slice(start).findIndex((line) => line && !line.startsWith(" ".repeat(10)));
  return lines
    .slice(start, start + length)
    .map((line) => line.slice(10))
    .join("\n");
}

// Answers a request with the next recorded answer for it, and the last one again after that. Logs what was sent.
const curl = `#!/usr/bin/env node
const { appendFileSync, copyFileSync, readFileSync, writeFileSync } = require("node:fs");
const sent = { method: "GET", headers: [], data: [], form: [] };
let output, format;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  if (args[i] === "-X") sent.method = args[++i];
  else if (args[i] === "-H") sent.headers.push(args[++i]);
  else if (args[i] === "-d") sent.data.push(args[++i]);
  else if (args[i] === "-F") sent.form.push(args[++i]);
  else if (args[i] === "-T") sent.file = args[++i];
  else if (args[i] === "-o") output = args[++i];
  else if (args[i] === "-w") format = args[++i];
  else if (args[i] === "--proto" || args[i] === "--proto-redir") i++;
  else if (args[i].startsWith("https://")) sent.url = args[i];
}
appendFileSync(process.env.LOG, JSON.stringify(sent) + "\\n");
const answers = JSON.parse(readFileSync("answers.json", "utf8"));
const signed = sent.headers.some((header) => header.startsWith("Authorization:"));
const key = [sent.method + " " + sent.url + (signed ? "" : " anonymously"), sent.method + " " + sent.url].find((key) => key in answers);
if (!key) {
  console.error("no recorded answer for " + sent.method + " " + sent.url);
  process.exit(7);
}
const list = [answers[key]].flat();
const answer = list[0];
if (list.length > 1) writeFileSync("answers.json", JSON.stringify({ ...answers, [key]: list.slice(1) }));
const { status = 200, body = {}, file } = answer;
if (file) copyFileSync(file, output);
else if (output && output !== "/dev/null") writeFileSync(output, typeof body === "string" ? body : JSON.stringify(body));
else if (!output) process.stdout.write(typeof body === "string" ? body : JSON.stringify(body));
if (format) process.stdout.write(String(status));
else if (status >= 400) process.exit(22);
`;

function zip(dir, name, files) {
  const from = join(dir, `${name}.d`);
  mkdirSync(from, { recursive: true });
  for (const [file, text] of Object.entries(files)) writeFileSync(join(from, file), text);
  const result = spawnSync("zip", ["-q", "-X", join(dir, name), ...Object.keys(files)], { cwd: from });
  assert.equal(result.status, 0);
}
const digest = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));

/** A release's packages and manifest, as `pnpm run package` writes them, in a directory of their own. */
function release(t, { chromeId = CHROME_ID, contents = {}, manifest: change = () => {} } = {}) {
  const dir = sandbox(t, { "bin/curl": curl, "bin/sleep": "#!/usr/bin/env bash\n", "answers.json": "{}" });
  const gecko = { version: VERSION, browser_specific_settings: { gecko: { id: GUID } } };
  zip(dir, PACKAGE("chromium"), { "manifest.json": JSON.stringify(contents.chromium ?? { version: VERSION }) });
  zip(dir, PACKAGE("firefox"), { "manifest.json": JSON.stringify(contents.firefox ?? gecko), "background.js": "1" });
  zip(dir, PACKAGE("source"), { "README.md": "source" });
  const built = (id) => ({ id, state: "built", url: null });
  const packed = (name) => ({ file: PACKAGE(name), sha256: digest(join(dir, PACKAGE(name))) });
  const manifest = {
    schema: 1,
    version: VERSION,
    revision: SHA,
    targets: {
      chromium: {
        ...packed("chromium"),
        version: VERSION,
        stores: { "chrome-web-store": built(chromeId), "opera-addons": built(null) },
      },
      firefox: { ...packed("firefox"), version: VERSION, stores: { "firefox-amo": built(GUID) } },
    },
    source: packed("source"),
    listing: {
      reviewerNotes: "Build it like this",
      license: "GPL-3.0-only",
      locales: { en: { name: "Xenon Sync", summary: "Bookmarks and tabs" } },
    },
  };
  change(manifest);
  writeFileSync(join(dir, MANIFEST), JSON.stringify(manifest));
  return dir;
}

function step(dir, job, name, env) {
  writeFileSync(join(dir, "log"), "");
  writeFileSync(join(dir, "step.sh"), script(job, name));
  const github = { GITHUB_ENV: join(dir, "env"), GITHUB_STEP_SUMMARY: join(dir, "summary") };
  // As GitHub runs `shell: bash`.
  const args = ["--noprofile", "--norc", "-eo", "pipefail", "step.sh"];
  const { status, output, log } = run(dir, "bash", args, { ...github, ...env });
  const sent = log.filter(Boolean).map((line) => JSON.parse(line));
  return { status, output, sent, requests: sent.map(({ method, url }) => `${method} ${url}`) };
}

const check = (dir, env = {}) =>
  step(dir, "chrome", "Check the packages", {
    TAG: `v${VERSION}`,
    SHA,
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REF: "refs/heads/main",
    ...env,
  });

// --- Before a store is reached ---

test("only the packages a manifest describes, of a stable version, from a run started on main, get past the check", (t) => {
  assert.equal(check(release(t)).status, 0);
  assert.equal(check(release(t, { chromeId: null }), { SHA: "" }).status, 0, "a lookup of a version out by hand");

  const repacked = release(t);
  zip(repacked, PACKAGE("chromium"), { "background.js": "changed after the build" });
  for (const [dir, env, error] of [
    [release(t), { GITHUB_EVENT_NAME: "pull_request" }, /started by hand on main/],
    [release(t), { GITHUB_REF: "refs/heads/topic" }, /started by hand on main/],
    [release(t), { TAG: `v${VERSION}-rc.1` }, /never in a store/],
    [release(t), { SHA: "f".repeat(40) }, /not of version 1\.3\.0 at the released commit/],
    [release(t), { TAG: "v1.4.0" }, /no xenon-sync-extension-1\.4\.0\.json/],
    [repacked, {}, /chromium-1\.3\.0\.zip is not the package/],
    [release(t, { contents: { chromium: { version: "1.2.9" } } }), {}, /chromium-1\.3\.0\.zip has another version/],
    [release(t, { contents: { firefox: { version: VERSION } } }), {}, /firefox-1\.3\.0\.zip has another .*ID/],
  ]) {
    const { status, output } = check(dir, env);
    assert.equal(status, 1);
    assert.match(output, error);
  }
});

// --- The stores ---

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const account = JSON.stringify({
  client_email: "publisher@project.iam.gserviceaccount.com",
  private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
});
const secrets = {
  chrome: { CHROME_PUBLISHER_ID: "publisher", CHROME_SERVICE_ACCOUNT_KEY: account },
  firefox: { AMO_JWT_ISSUER: "user:1:2", AMO_JWT_SECRET: "amo_secret_123" },
};
const configured = { chrome: { ...secrets.chrome, CHROME_EXTENSION_ID: CHROME_ID }, firefox: secrets.firefox };

function store(job, dir, answers, env = {}) {
  writeFileSync(join(dir, "answers.json"), JSON.stringify(answers));
  const result = step(dir, job, "Submit or look up", {
    VERSION,
    SUBMIT: "true",
    STORE_SUBMISSIONS: "enabled",
    ...configured[job],
    ...env,
  });
  const file = join(dir, `store-state-${job}.json`);
  return { ...result, state: existsSync(file) ? Object.values(readJson(file))[0] : undefined };
}
const lookup = { SUBMIT: "false", STORE_SUBMISSIONS: "" };

for (const [job, missing] of [
  ["chrome", "CHROME_EXTENSION_ID"],
  ["chrome", "CHROME_SERVICE_ACCOUNT_KEY"],
  ["firefox", "AMO_JWT_SECRET"],
]) {
  test(`${job} without ${missing} is asked nothing, and a release that wants to submit there fails`, (t) => {
    const release_ = store(job, release(t), {}, { [missing]: "" });
    assert.equal(release_.status, 1);
    assert.match(release_.output, new RegExp(`environment has no ${missing}`));
    const looked = store(job, release(t), {}, { ...lookup, [missing]: "" });
    assert.equal(looked.status, 0, looked.output);
    for (const { sent, state } of [release_, looked]) assert.deepEqual({ sent, state }, { sent: [], state: undefined });
  });
}

for (const job of ["chrome", "firefox"])
  test(`a release sends nothing to ${job} until its environment switches submissions on`, (t) => {
    for (const value of ["", "true"]) {
      const { status, output, sent, state } = store(job, release(t), {}, { STORE_SUBMISSIONS: value });
      assert.deepEqual({ status, sent, state }, { status: 0, sent: [], state: undefined });
      assert.match(output, /::notice::Nothing was sent/);
    }
  });

// --- Chrome Web Store ---

const TOKEN = "POST https://oauth2.googleapis.com/token";
const ITEM = `publishers/publisher/items/${CHROME_ID}`;
const STATUS = `GET https://chromewebstore.googleapis.com/v2/${ITEM}:fetchStatus`;
const UPLOAD = `POST https://chromewebstore.googleapis.com/upload/v2/${ITEM}:upload`;
const PUBLISH = `POST https://chromewebstore.googleapis.com/v2/${ITEM}:publish`;
const LISTING = `https://chromewebstore.google.com/detail/${CHROME_ID}`;

const revision = (state, crxVersion = VERSION) => ({
  state,
  distributionChannels: [{ deployPercentage: 100, crxVersion }],
});
const chromeAnswers = (item = {}, more = {}) => ({
  [TOKEN]: { body: { access_token: "ya29.token" } },
  [STATUS]: { body: { itemId: CHROME_ID, publishedItemRevisionStatus: revision("PUBLISHED", "1.2.9"), ...item } },
  [UPLOAD]: { body: { itemId: CHROME_ID, crxVersion: VERSION, uploadState: "SUCCEEDED" } },
  [PUBLISH]: { body: { itemId: CHROME_ID, state: "PENDING_REVIEW" } },
  ...more,
});

/** The claims of the service account's request, after checking its signature. */
function claims({ data }) {
  const assertion = data.find((field) => field.startsWith("assertion=")).slice("assertion=".length);
  const [header, payload, signature] = assertion.split(".");
  assert.ok(verify("sha256", `${header}.${payload}`, publicKey, Buffer.from(signature, "base64url")));
  return JSON.parse(Buffer.from(payload, "base64url"));
}

test("Chrome gets the package once, for a staged publication, signed for by the service account", (t) => {
  const { status, output, sent, requests, state } = store("chrome", release(t), chromeAnswers());
  assert.equal(status, 0, output);
  assert.deepEqual(requests, [TOKEN, STATUS, UPLOAD, PUBLISH]);
  const { iss, aud, scope, iat, exp } = claims(sent[0]);
  assert.deepEqual(
    { iss, aud, scope, lifetime: exp - iat },
    {
      iss: "publisher@project.iam.gserviceaccount.com",
      aud: "https://oauth2.googleapis.com/token",
      scope: "https://www.googleapis.com/auth/chromewebstore",
      lifetime: 600,
    },
  );
  assert.equal(sent[2].file, PACKAGE("chromium"));
  assert.deepEqual(sent[3].data, ['{"publishType":"STAGED_PUBLISH"}']);
  assert.deepEqual(state, { id: CHROME_ID, state: "under-review", url: null });
});

test("Chrome's slow upload is waited for before it is submitted", (t) => {
  const item = { itemId: CHROME_ID };
  const { requests, state } = store(
    "chrome",
    release(t),
    chromeAnswers(
      {},
      {
        [UPLOAD]: { body: { ...item, uploadState: "IN_PROGRESS" } },
        [STATUS]: [
          { body: item },
          { body: { ...item, lastAsyncUploadState: "IN_PROGRESS" } },
          { body: { ...item, lastAsyncUploadState: "SUCCEEDED" } },
        ],
      },
    ),
  );
  assert.deepEqual(requests, [TOKEN, STATUS, UPLOAD, STATUS, STATUS, PUBLISH]);
  assert.equal(state.state, "under-review");
});

test("a release run again sends Chrome nothing it already has", (t) => {
  for (const [submitted, state] of [
    ["PENDING_REVIEW", "under-review"],
    ["STAGED", "staged"],
  ]) {
    const again = store("chrome", release(t), chromeAnswers({ submittedItemRevisionStatus: revision(submitted) }));
    assert.equal(again.status, 0, again.output);
    assert.deepEqual(again.requests, [TOKEN, STATUS]);
    assert.equal(again.state.state, state);
  }
});

test("a Chrome submission that failed after the upload is resumed", (t) => {
  const dir = release(t);
  const failed = store("chrome", dir, chromeAnswers({}, { [PUBLISH]: { status: 503, body: "<html>down</html>" } }));
  assert.equal(failed.status, 1);
  assert.match(failed.output, /:publish: HTTP 503/);
  assert.equal(failed.state.state, "configured");
  const resumed = store("chrome", dir, chromeAnswers());
  assert.equal(resumed.status, 0, resumed.output);
  assert.equal(resumed.state.state, "under-review");
});

test("Chrome's refusals stop the release", (t) => {
  const refusal = (dir, answers) => {
    const { status, output, requests, state } = store("chrome", dir, answers);
    assert.equal(status, 1);
    assert.ok(!requests.includes(PUBLISH));
    return { output, state: state?.state };
  };
  const rejected = { submittedItemRevisionStatus: revision("REJECTED") };
  assert.equal(refusal(release(t), chromeAnswers(rejected)).state, "rejected");
  assert.equal(refusal(release(t), chromeAnswers({ takenDown: true })).state, "rejected");
  const failed = { body: { itemId: CHROME_ID, uploadState: "FAILED" } };
  assert.equal(refusal(release(t), chromeAnswers({}, { [UPLOAD]: failed })).state, "rejected");
  const answered = store(
    "chrome",
    release(t),
    chromeAnswers({}, { [PUBLISH]: { body: { itemId: CHROME_ID, state: "REJECTED" } } }),
  );
  assert.deepEqual([answered.status, answered.state.state], [1, "rejected"]);
  const other = { body: { itemId: CHROME_ID, uploadState: "SUCCEEDED", crxVersion: "1.2.9" } };
  assert.match(refusal(release(t), chromeAnswers({}, { [UPLOAD]: other })).output, /another version than 1\.3\.0/);
  assert.match(refusal(release(t), chromeAnswers({ itemId: "p".repeat(32) })).output, /another item/);
});

test("Chrome is reached only for the item that targets.ts names, which a first submission by hand creates", (t) => {
  for (const [chromeId, error] of [
    [null, /Make the first submission by hand/],
    ["p".repeat(32), /not the item in extension\/targets\.ts/],
  ]) {
    const { status, output, sent } = store("chrome", release(t, { chromeId }), chromeAnswers());
    assert.equal(status, 1);
    assert.match(output, error);
    assert.deepEqual(sent, []);
  }
});

test("a lookup reads Chrome without write access, and calls a version public only once its listing opens", (t) => {
  const published = { publishedItemRevisionStatus: revision("PUBLISHED") };
  for (const [item, page, state, url] of [
    [published, 200, "public", LISTING],
    [published, 404, "staged", null],
    [{ submittedItemRevisionStatus: revision("STAGED") }, 200, "staged", null],
    [{ submittedItemRevisionStatus: revision("REJECTED") }, 200, "rejected", null],
    [{ ...published, takenDown: true }, 200, "rejected", null],
    [{}, 200, "configured", null],
  ]) {
    const answers = chromeAnswers(item, { [`GET ${LISTING}`]: { status: page } });
    // The version that was submitted by hand has no ID in its manifest yet.
    const found = store("chrome", release(t, { chromeId: null }), answers, lookup);
    assert.equal(found.status, 0, found.output);
    assert.deepEqual(found.state, { id: CHROME_ID, state, url });
    assert.equal(claims(found.sent[0]).scope, "https://www.googleapis.com/auth/chromewebstore.readonly");
    assert.deepEqual(
      found.requests.filter((request) => !request.startsWith("GET")),
      [TOKEN],
    );
  }
});

// --- Firefox Add-ons ---

const AMO = "https://addons.mozilla.org/api/v5/addons";
const ADDON = `GET ${AMO}/addon/${GUID}/`;
const FOUND = `GET ${AMO}/addon/${GUID}/versions/${VERSION}/`;
const AMO_UPLOAD = `POST ${AMO}/upload/`;
const VALIDATED = `GET ${AMO}/upload/u-1/`;
const CREATE = `POST ${AMO}/addon/${GUID}/versions/`;
const NOTES = `PATCH ${AMO}/addon/${GUID}/versions/7/`;
const XPI = "https://addons.mozilla.org/firefox/downloads/file/7/xenon_sync.xpi";
const AMO_LISTING = "https://addons.mozilla.org/en-US/firefox/addon/xenon-sync/";

const addon = (version) => ({
  body: { guid: GUID, status: "public", is_disabled: false, url: AMO_LISTING, current_version: { version } },
});
const amoVersion = (status) => ({
  body: { id: 7, version: VERSION, channel: "listed", file: { status, url: XPI } },
});
const amoAnswers = (more = {}) => ({
  [ADDON]: addon("1.2.9"),
  [FOUND]: { status: 404 },
  [AMO_UPLOAD]: { body: { uuid: "u-1" } },
  [VALIDATED]: [{ body: { processed: false } }, { body: { processed: true, valid: true } }],
  [CREATE]: amoVersion("unreviewed"),
  [NOTES]: {},
  [`GET ${XPI}`]: { file: "signed.xpi" },
  ...more,
});
/** What AMO serves for the package: the same files, signed. */
function signed(dir, background = "1") {
  const manifest = readFileSync(join(dir, `${PACKAGE("firefox")}.d`, "manifest.json"), "utf8");
  mkdirSync(join(dir, "signed.xpi.d/META-INF"), { recursive: true });
  zip(dir, "signed.xpi", {
    "manifest.json": manifest,
    "background.js": background,
    "META-INF/mozilla.rsa": "signature",
  });
  return dir;
}

test("Firefox gets a listed version once, with its source, its license and the reviewer notes", (t) => {
  const { status, output, sent, requests, state } = store("firefox", release(t), amoAnswers());
  assert.equal(status, 0, output);
  assert.deepEqual(requests, [ADDON, FOUND, AMO_UPLOAD, VALIDATED, VALIDATED, CREATE, NOTES]);
  assert.deepEqual(sent[2].form, [`upload=@${PACKAGE("firefox")}`, "channel=listed"]);
  assert.deepEqual(sent[5].form, ["upload=u-1", `source=@${PACKAGE("source")}`]);
  assert.deepEqual(JSON.parse(sent[6].data[0]), { approval_notes: "Build it like this", license: "GPL-3.0-only" });
  assert.deepEqual(state, { id: GUID, state: "under-review", url: null });
});

test("a Firefox submission that failed after its version was created gets only its notes", (t) => {
  const dir = signed(release(t));
  const failed = store("firefox", dir, amoAnswers({ [NOTES]: { status: 500 } }));
  assert.equal(failed.status, 1);
  assert.equal(failed.state.state, "under-review");
  const resumed = store("firefox", dir, amoAnswers({ [FOUND]: amoVersion("unreviewed") }));
  assert.equal(resumed.status, 0, resumed.output);
  assert.deepEqual(resumed.requests, [ADDON, FOUND, `GET ${XPI}`, NOTES]);
});

test("a version that Firefox has with other files stops the release and the lookup", (t) => {
  for (const env of [{}, lookup]) {
    const dir = signed(release(t), "2");
    const { status, output, sent, state } = store("firefox", dir, amoAnswers({ [FOUND]: amoVersion("public") }), env);
    assert.equal(status, 1);
    assert.match(output, /package contents hash .* reconcile on AMO/);
    assert.ok(sent.every(({ method }) => method === "GET"));
    assert.equal(state, undefined);
  }
});

test("Firefox's refusals stop the release", (t) => {
  const refusal = (answers) => {
    const { status, output, requests, state } = store("firefox", release(t), amoAnswers(answers));
    assert.equal(status, 1);
    assert.ok(!requests.includes(CREATE));
    return { output, state: state?.state };
  };
  const messages = [{ type: "error", message: "Bad manifest" }];
  const invalid = refusal({ [VALIDATED]: { body: { processed: true, valid: false, validation: { messages } } } });
  assert.equal(invalid.state, "rejected");
  assert.match(invalid.output, /Bad manifest/);
  assert.equal(refusal({ [FOUND]: amoVersion("disabled") }).state, "rejected");
  const created = store("firefox", release(t), amoAnswers({ [CREATE]: amoVersion("disabled") }));
  assert.deepEqual([created.status, created.state.state], [1, "rejected"]);
  const unlisted = { [ADDON]: { status: 404 } };
  assert.match(refusal(unlisted).output, /Make the first submission by hand/);
});

test("a lookup calls a Firefox version public only while everyone's listing offers it", (t) => {
  const hidden = { [`${ADDON} anonymously`]: { status: 401 }, [ADDON]: { body: { guid: GUID, status: "nominated" } } };
  for (const [answers, state, url] of [
    [{ [ADDON]: addon(VERSION), [FOUND]: amoVersion("public") }, "public", AMO_LISTING],
    [{ [ADDON]: addon("1.2.9"), [FOUND]: amoVersion("public") }, "staged", null],
    [{ ...hidden, [FOUND]: amoVersion("unreviewed") }, "under-review", null],
    [{ [FOUND]: amoVersion("disabled") }, "rejected", null],
    [{}, "configured", null],
  ]) {
    const found = store("firefox", signed(release(t)), amoAnswers(answers), lookup);
    assert.equal(found.status, 0, found.output);
    assert.deepEqual(found.state, { id: GUID, state, url });
    assert.ok(found.sent.every(({ method }) => method === "GET"));
  }
});

test("a lookup that cannot see the public Firefox listing fails and leaves the state alone", (t) => {
  const answers = amoAnswers({ [`${ADDON} anonymously`]: { status: 503 }, [FOUND]: amoVersion("public") });
  const { status, output, state } = store("firefox", signed(release(t)), answers, lookup);
  assert.deepEqual({ status, state }, { status: 1, state: undefined });
  assert.match(output, /did not show the public listing: HTTP 503/);
});

test("no output shows a credential", (t) => {
  const failure = { status: 403, body: { error: { message: "no access" }, detail: "no access" } };
  for (const [job, answers] of [
    ["chrome", chromeAnswers({}, { [UPLOAD]: failure })],
    ["firefox", amoAnswers({ [AMO_UPLOAD]: failure })],
  ]) {
    const { output, sent } = store(job, release(t), answers);
    assert.match(output, /HTTP 403 .*no access/);
    const shown = output.replace("::add-mask::ya29.token", "");
    const tokens = sent.flatMap(({ headers, data }) => [...headers.map((h) => h.split(" ").at(-1)), ...data]);
    for (const secret of [...tokens, "ya29.token", "amo_secret_123", "PRIVATE KEY"])
      assert.ok(!shown.includes(secret), `${job} shows ${secret}`);
  }
});

// --- The manifest ---

const OPERA_LISTING = "https://addons.opera.com/en/extensions/details/xenon-sync/";

function record(dir, env = {}, answers = {}) {
  writeFileSync(join(dir, "answers.json"), JSON.stringify(answers));
  const { status, output } = step(dir, "record", "Write the manifest", { VERSION, ...env });
  const { chromium, firefox } = readJson(join(dir, MANIFEST)).targets;
  return { status, output, stores: { ...chromium.stores, ...firefox.stores } };
}

test("the manifest gets what the stores said, and a store that was not asked stays built without a link", (t) => {
  const dir = release(t, { chromeId: null });
  const before = readJson(join(dir, MANIFEST));
  store("firefox", signed(dir), amoAnswers({ [ADDON]: addon(VERSION), [FOUND]: amoVersion("public") }), lookup);
  const { status, output, stores } = record(dir);
  assert.equal(status, 0, output);
  assert.deepEqual(stores, {
    "chrome-web-store": { id: null, state: "built", url: null },
    "opera-addons": { id: null, state: "built", url: null },
    "firefox-amo": { id: GUID, state: "public", url: AMO_LISTING },
  });
  const after = readJson(join(dir, MANIFEST));
  after.targets.firefox.stores = before.targets.firefox.stores;
  assert.deepEqual(after, before, "nothing else changes");
  assert.equal(record(release(t)).status, 0, "no store was asked");
});

test("an operator can say how Opera's review stands, but a public link has to open and show this extension's version", (t) => {
  const page = (body, status = 200) => ({ [`GET ${OPERA_LISTING}`]: { status, body } });
  const opera = (env, answers) => {
    const { status, stores } = record(release(t), env, answers);
    return { status, ...stores["opera-addons"] };
  };
  const link = { OPERA: "public", OPERA_URL: OPERA_LISTING };
  assert.deepEqual(opera({ OPERA: "under-review", OPERA_URL: OPERA_LISTING }), {
    status: 0,
    id: null,
    state: "under-review",
    url: null,
  });
  const shows = (text) => page(`<h1>Xenon Sync</h1> ${text}`);
  assert.deepEqual(opera(link, shows(`<dd>${VERSION}</dd>`)), {
    status: 0,
    id: null,
    state: "public",
    url: OPERA_LISTING,
  });
  const refused = { status: 1, id: null, state: "built", url: null };
  assert.deepEqual(opera(link, shows("<dd>11.3.0</dd> <dd>1.3.01</dd> <dd>1x3.0</dd>")), refused);
  assert.deepEqual(opera(link, page(`<h1>Another add-on</h1> <dd>${VERSION}</dd>`)), refused);
  assert.deepEqual(opera(link, page(`Xenon Sync ${VERSION}`, 404)), refused);
  assert.deepEqual(opera({ ...link, OPERA_URL: "https://example.test/extensions/details/xenon-sync/" }), refused);
});

// --- The workflow files ---

test("only a stable release submits, and a store's credentials stay in the job of its protected environment", () => {
  assert.deepEqual(
    under(workflow("release.yml"), "on").filter((line) => !line.startsWith("tag:") && !line.startsWith("sha:")),
    ["workflow_dispatch:", "inputs:"],
  );
  const call = under(workflow("release.yml"), "stores");
  for (const line of [
    "needs: [preflight, extension]",
    "if: ${{ !failure() && !cancelled() && needs.preflight.outputs.prerelease != 'true' }}",
    "uses: ./.github/workflows/extension-stores.yml",
    "submit: true",
  ])
    assert.ok(call.includes(line), line);
  // The tag waits for the stores, so a release a store refused has none.
  assert.ok(
    under(workflow("release.yml"), "release")[0].includes("extension, stores]"),
    "the release job does not need the stores",
  );

  const stores = workflow("extension-stores.yml");
  const dispatch = stores.slice(stores.indexOf("workflow_dispatch:"), stores.indexOf("\npermissions:"));
  assert.ok(!dispatch.includes("submit:"), "a run started by hand could submit");
  assert.doesNotMatch(stores, /actions\/checkout|actions\/setup-|pull_request|\bpush:/);
  const jobs = Object.fromEntries(["chrome", "firefox", "record"].map((job) => [job, under(stores, job).join("\n")]));
  const read = (job) => [...jobs[job].matchAll(/secrets\.(\w+)/g)].map(([, name]) => name);
  assert.deepEqual(read("chrome"), Object.keys(secrets.chrome));
  assert.deepEqual(read("firefox"), Object.keys(secrets.firefox));
  assert.deepEqual(read("record"), []);
  assert.match(jobs.chrome, /^environment: chrome-web-store$/m);
  assert.match(jobs.firefox, /^environment: firefox-amo$/m);
  for (const [, action] of stores.matchAll(/uses: (\S+)/g)) assert.match(action, /@[0-9a-f]{40}$/);
});
