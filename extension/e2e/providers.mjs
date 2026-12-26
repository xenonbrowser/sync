// Apple, Google, GitHub, Resend and PostHog as the managed service and a person signing in meet them, on this
// machine. The local backend reaches them through `proxy`, which knows no other host; a browser maps the sign-in
// hosts to `address`. No request leaves this machine.
import { execFileSync } from "child_process";
import { createHash, generateKeyPairSync, randomBytes, X509Certificate } from "crypto";
import { readFileSync } from "fs";
import http from "http";
import https from "https";
import net from "net";
import { join } from "path";

/** Where a browser goes to sign in. */
export const SIGN_IN_HOSTS = ["appleid.apple.com", "accounts.google.com", "github.com"];
const ISSUERS = {
  "appleid.apple.com/auth/token": "https://appleid.apple.com",
  "oauth2.googleapis.com/token": "https://accounts.google.com",
  "github.com/login/oauth/access_token": null,
};
const POSTHOG_HOST = "eu.i.posthog.com";
const SERVICE_HOSTS = [...SIGN_IN_HOSTS, "oauth2.googleapis.com", "api.github.com", "api.resend.com", POSTHOG_HOST];
/** Who signs in here gets an answer from the provider that the service can't use. */
export const OUTAGE = "outage";

const secret = () => randomBytes(32).toString("base64url");

/** What turns every provider on in the service. */
export const providerVariables = () => ({
  AUTH_APPLE_CLIENT_ID: "client-e2e",
  AUTH_APPLE_TEAM_ID: "TEAME2E000",
  AUTH_APPLE_KEY_ID: "KEYE2E0000",
  // On one line, as the file the variables are set from needs it.
  AUTH_APPLE_PRIVATE_KEY: generateKeyPairSync("ec", { namedCurve: "P-256" })
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .trim()
    .replaceAll("\n", "\\n"),
  AUTH_GOOGLE_CLIENT_ID: "client-e2e",
  AUTH_GOOGLE_CLIENT_SECRET: secret(),
  AUTH_GITHUB_CLIENT_ID: "client-e2e",
  AUTH_GITHUB_CLIENT_SECRET: secret(),
  XENON_EMAIL_KEYS: `1:${secret()}`,
  XENON_RESEND_API_KEY: secret(),
  XENON_EMAIL_FROM: "Xenon <codes@example.test>",
  XENON_POSTHOG_KEY: `phc_${"e2e".repeat(8)}`,
  XENON_POSTHOG_HOST: `https://${POSTHOG_HOST}`,
});

/** A self-signed certificate for `hosts`, and how Chromium names it to accept it. */
export function certificate(dir, name, hosts) {
  const [key, file] = ["key", "cert"].map((kind) => join(dir, `${name}-${kind}.pem`));
  execFileSync(
    "openssl",
    ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", `/CN=xenon-e2e-${name}`].concat(
      ["-keyout", key, "-out", file, "-addext", `subjectAltName=${hosts.map((host) => `DNS:${host}`).join(",")}`],
      // The backend trusts it as an authority and gets it from the server too.
      ["-addext", "basicConstraints=critical,CA:FALSE"],
    ),
    { stdio: "ignore" },
  );
  const cert = readFileSync(file);
  const spki = createHash("sha256")
    .update(new X509Certificate(cert).publicKey.export({ type: "spki", format: "der" }))
    .digest("base64");
  return { file, spki, options: { cert, key: readFileSync(key) } };
}

/** Resolves to the address `server` gets on this machine. */
export const listen = (server) =>
  new Promise((done) => server.listen(0, "127.0.0.1", () => done(`127.0.0.1:${server.address().port}`)));

const text = async (req) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
};

/** Makes `server` a proxy to the address `route` gives for a host, and to nothing else. */
export function connectProxy(server, route) {
  server.on("connect", (req, socket, head) => {
    const [host, port] = req.url.split(":");
    socket.on("error", () => {});
    const to = port === "443" ? route(host) : undefined;
    if (!to) return socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    const [address, toPort] = to.split(":");
    const forward = net.connect(Number(toPort), address, () => {
      socket.write("HTTP/1.1 200 OK\r\n\r\n");
      forward.write(head);
      socket.pipe(forward).pipe(socket);
    });
    forward.on("error", () => socket.destroy());
    socket.on("close", () => forward.destroy());
  });
}

const escape = (value) => value.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

/** The provider's page. The person names who they are, or cancels. */
const signInPage = (asked) => `<!doctype html><title>Sign in</title><form method="post" action="/e2e/answer">
  ${["state", "redirect_uri", "code_challenge", "response_mode"]
    .map((name) => `<input type="hidden" name="${name}" value="${escape(asked.get(name) ?? "")}">`)
    .join("")}
  <input name="identity" aria-label="Identity"><button>Continue</button>
  <button name="cancel" value="1">Cancel</button></form>`;

/** Starts them all. `callbackOrigin` is the service's address as a browser reaches it. */
export async function startProviders(dir, callbackOrigin) {
  const { file, spki, options } = certificate(dir, "providers", SERVICE_HOSTS);
  const grants = new Map();
  const seen = { mails: [], reports: [], refused: [], hosts: [] };

  const answerSignIn = (form, host, res) => {
    const answer = new URLSearchParams({ state: form.get("state") });
    if (form.has("cancel")) {
      answer.set("error", host === "appleid.apple.com" ? "user_cancelled_authorize" : "access_denied");
    } else {
      const code = secret();
      grants.set(code, {
        identity: form.get("identity"),
        challenge: form.get("code_challenge"),
        redirectUri: form.get("redirect_uri"),
      });
      answer.set("code", code);
    }
    const target = callbackOrigin + new URL(form.get("redirect_uri")).pathname;
    if (form.get("response_mode") !== "form_post") {
      return res.writeHead(303, { Location: `${target}?${answer}` }).end();
    }
    const fields = [...answer].map(([name, value]) => `<input type="hidden" name="${name}" value="${escape(value)}">`);
    res.setHeader("Content-Type", "text/html");
    res.end(
      `<form method="post" action="${target}">${fields.join("")}</form><script>document.forms[0].submit()</script>`,
    );
  };

  const answer = async (req, res) => {
    const host = req.headers.host.split(":")[0];
    const { pathname, searchParams } = new URL(req.url, `https://${host}`);
    const body = await text(req);
    const json = (value, status = 200) =>
      res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value));
    if (SIGN_IN_HOSTS.includes(host) && req.method === "GET") {
      return res.setHeader("Content-Type", "text/html").end(signInPage(searchParams));
    }
    if (pathname === "/e2e/answer") return answerSignIn(new URLSearchParams(body), host, res);
    if (host === "api.resend.com") {
      const { to, text: message } = JSON.parse(body);
      seen.mails.push({ to: to[0], code: /\b(\d{6})\b/.exec(message)[1] });
      return json({});
    }
    if (host === POSTHOG_HOST) return (seen.reports.push(JSON.parse(body)), json({}));
    if (host === "api.github.com") {
      if (pathname === "/user/emails") return json([]);
      const id = Number(req.headers.authorization.replace("Bearer ", ""));
      return json({ id, login: "synthetic" });
    }
    const issuer = ISSUERS[host + pathname];
    if (issuer === undefined) return json({}, 404);
    const sent = new URLSearchParams(body);
    const grant = grants.get(sent.get("code"));
    grants.delete(sent.get("code"));
    if (grant?.identity === OUTAGE) return json({}, 503);
    const proof = createHash("sha256")
      .update(sent.get("code_verifier") ?? "")
      .digest("base64url");
    if (!grant || proof !== grant.challenge || sent.get("redirect_uri") !== grant.redirectUri)
      return json({ error: "invalid_grant" }, 400);
    if (!issuer) return json({ access_token: grant.identity });
    const claims = { iss: issuer, sub: grant.identity, aud: "client-e2e", exp: Date.now() / 1000 + 600 };
    json({ id_token: `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.c2ln` });
  };
  const server = https.createServer(options, (req, res) => {
    answer(req, res).catch((error) => {
      console.error(`${req.headers.host}${req.url}: ${error}`);
      res.writeHead(500).end();
    });
  });
  const address = await listen(server);

  // Also answers what the providers have seen, for a test in another process.
  const proxy = http.createServer((req, res) => res.end(JSON.stringify(seen)));
  connectProxy(proxy, (host) => {
    const known = SERVICE_HOSTS.includes(host);
    seen[known ? "hosts" : "refused"].push(host);
    return known ? address : undefined;
  });
  return { address, spki, certFile: file, proxy: `http://${await listen(proxy)}`, seen };
}
