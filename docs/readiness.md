# Readiness before hosted provisioning

One report says whether a revision of this repository is ready for the managed
service and its sites to be provisioned. It combines the checks that already
exist with two synthetic protocol clients that run against the built images.
Every result comes from disposable environments: a test PostgreSQL, temporary
SQLite files, an in-process S3 service, an in-memory Convex deployment and
throwaway Docker volumes. No provider credential, live service, store
listing, extension, native app, release or deployment is involved.

This is not hosted verification. Owner-authorized setup of the deployed
account service, portal, status page, domains, mail, aggregate reporting and
backups is separate work (XSYNC-19). It starts from a passing report and checks
the deployed service at the revision that report names.

## Run it

The [Readiness workflow](../.github/workflows/readiness.yml) runs on a manual
dispatch (with an optional `sha`), and on a pull request that changes the
readiness scripts, the single-container image or the Compose files. Each job
checks out the same commit. On a pull request that is its merge commit. The
workflow has three parts:

1. `ci` calls [ci.yml](../.github/workflows/ci.yml) with the `server`, `hosted`,
   `web`, `js` and `conformance` suites. It publishes `xenon-conformance-report`.
2. `readiness / operator guides (two clients)` builds the single-container image
   with `docker buildx bake` and runs
   [conformance/operators.sh](../conformance/operators.sh). It publishes
   `readiness-operators`.
3. `readiness / report` runs [conformance/readiness.mjs](../conformance/readiness.mjs)
   on both results and the CI outcome. It publishes `xenon-readiness-report` and
   fails on any missing, failed or mismatched result.

To reproduce locally, from the repository root with the workspace installed and
Docker running:

```bash
export XENON_CONFORMANCE_REVISION="$(git rev-parse HEAD)"
docker buildx bake
conformance/operators.sh "$(mktemp -d)"
```

For the conformance part, follow
[Conformance across configurations](testing.md#conformance-across-configurations)
in the same shell, so both results name the same revision. Then pass them to
`node conformance/readiness.mjs --revision "$XENON_CONFORMANCE_REVISION"
--conformance <conformance-report.json> --operators <dir> --ci success`.
`--ci` takes the result of the CI suites on that same revision. With local
changes, set `XENON_CONFORMANCE_REVISION` to the commit you tested instead.
A guide fails when the image's tag moves to another build during the run, so
run one check at a time on a shared Docker daemon.

## What it checks

| Area                                                                                                                                                       | Evidence                                                                                                                                                                                                                                                                                                |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Managed profile and all six self-hosted configurations, including migration and rollback                                                                   | The conformance gate's seven configurations: protocol, file lifecycle and migration suites ([testing.md](testing.md#conformance-across-configurations))                                                                                                                                                 |
| Both operator guides set up successfully                                                                                                                   | `operators.sh`: the [quick start](installation.md#quick-start-one-container-with-sqlite) through `standalone/check.sh`, then a fresh installation. [Option B](installation.md#b-docker-compose-built-from-source) with PostgreSQL, built from the checkout and configured with the guide's own commands |
| Clean run and reconnect, encrypted writes, cursor replay, concurrent changes, pairing and rejection, restore points, quotas, revocation, recovery, erasure | [conformance/clients.mjs](../conformance/clients.mjs), two isolated clients against each guide's installation (below). The hosted adapters run the same traces against the Convex functions                                                                                                             |
| Both account paths                                                                                                                                         | Self-hosted: password (`password-path`) and recovery code (`recovery-path`). Managed: passkey and email-code sign-up and sign-in in `hosted/tests/accounts.test.ts` and `email.test.ts`                                                                                                                 |
| Public signup stays off                                                                                                                                    | Each guide restarts with `ALLOW_REGISTRATION=false` and checks that a new account is refused. The managed service is closed unless `XENON_REGISTRATION=true` (`hosted/tests/accounts.test.ts`)                                                                                                          |
| Self-hosted profiles do not depend on managed services                                                                                                     | No image either guide runs names a managed Xenon, Convex, Vercel, Resend or PostHog host (`standalone/no-managed-hosts.sh`). The `server` CI job traces every connection the six configurations open                                                                                                    |
| Account portal handoff: opened, declined, no installed client, an action the client does not offer; passkeys unsupported or cancelled                      | `web/src/hosted/App.test.tsx` with the synthetic client in `web/design-check/handoff-receiver.ts`. `design:check` repeats the opened and no-client states in a browser                                                                                                                                  |
| Status page during an outage, offline resources                                                                                                            | `web/status/status.test.ts`, and `design:check` with every other host unreachable                                                                                                                                                                                                                       |
| Privacy inventory, aggregate-only measurements                                                                                                             | `hosted/tests/privacy.test.ts`, `hosted/tests/metrics.test.ts`                                                                                                                                                                                                                                          |
| This repository's design pin, its updates and rollback                                                                                                     | `web/src/design-update.test.ts` for the web surfaces and the extension, the drift checks in `pnpm --dir web test`, and `design:check` in `web/` and `extension/` ([Design updates](../CONTRIBUTING.md#design-updates))                                                                                                                                                                     |
| Website: Sync, privacy and support pages, gated store links, its own design pin and rollback                                                               | The `xenonbrowser/browser` commits in [conformance/readiness.json](../conformance/readiness.json), each with its ticket and pull request. The report copies them so XSYNC-19 deploys those revisions or later ones                                                                                      |

### Two protocol clients

Each client has its own token, cursor, sequence counter and copy of the account
key. It does its own key work as [encryption.md](encryption.md) specifies:
HKDF, the account-key wrap, XChaCha20-Poly1305 record envelopes and the
login-with-device approval. It reaches the server through the public HTTP and
WebSocket API only. A password is replaced by random input to HKDF, because the
server never sees what Argon2id produces. The scenario stops at the first
failed check, and the report lists every check after it as missing.

| Check                            | What it proves                                                                                                                                                                        |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `version`                        | Registration is open for the run, protocol version 1                                                                                                                                  |
| `password-path`, `second-device` | A new account. Two devices sign in with the password and unwrap the same account key, each with its own credentials                                                                   |
| `encrypted-write`                | One device's encrypted bookmark reaches the other, which opens it                                                                                                                     |
| `replay`                         | A retried upload is a duplicate. Reading again from the saved cursor returns nothing new, and from zero returns the change once                                                       |
| `reconnect`                      | A live hint arrives. After a disconnect, a write and a reconnect, the device reads only what it missed                                                                                |
| `concurrent`                     | Two simultaneous writes with the same Lamport value are both kept. Both devices read the same log in the same order                                                                   |
| `pairing`                        | A third device asks to join. The approver sees its exact public key and encrypts the account key to it. The new device opens the key and the log, and the approval is handed out once |
| `pairing-rejection`              | A denied request reads as denied. A later approval is refused, and nothing is handed out                                                                                              |
| `restore-point`                  | A restore point written by one device opens on the other                                                                                                                              |
| `quota`                          | A second account fills its storage and is refused with `storage_quota_exceeded`. It reads only its own changes, and the first account can still write                                 |
| `revocation`                     | A device revoked from a web session loses its live channel and its token. The other device keeps working                                                                              |
| `recovery-path`                  | The recovery code unwraps the account key and replaces the password. The old password is refused, and existing device tokens keep working                                             |
| `erasure`                        | Deleting the account invalidates every device token and the password                                                                                                                  |

## The report

`xenon-readiness-report` holds one JSON object:

- `revision`: the commit every job checked out, and `result`: `passed` or `failed`.
- `versions`: the newest PostgreSQL and SQLite migrations and the Xenon Design pin at `revision`,
  and the protocol versions both installations reported.
- `fixtures`: each conformance fixture's path, schema and SHA-256.
- `configurations`: each of the seven configurations, and `operatorGuides`: each
  guide's image IDs and result.
- `ci`: the suites and their combined result. `website`: the website commits.
- `hostedVerification`: always `not covered`, naming the ticket that owns it.
- `errors`: every reason the revision is not ready.

The report and the evidence it reads hold check IDs, results, image IDs and
versions. A failed check adds its error message, which can quote a throwaway
server's reply about the run's synthetic `example.test` accounts. No provider
credential, real account or user data is involved.

## Known limitations

- Disposable environments only. Provider plans, regions, TLS, custom domains,
  passkeys on real origins, mail delivery, PostHog ingestion, backups at the
  provider and retention policies are XSYNC-19's to verify.
- The managed profile runs in `convex-test`, not a Convex deployment. Its
  external services are fakes: Resend at a recording transport, PostHog at
  `fetch`.
- The two clients are synthetic. The extension and the native app are not built
  or installed, and no store listing is needed. Client-only behaviour stays with
  their own adapters, as [conformance/profiles.json](../conformance/profiles.json)
  declares.
- Argon2id is not run. The server treats `authKey` and the wrapped keys as
  opaque, so the clients derive them from random input.
- The website evidence is the merged commits recorded in `readiness.json`. This
  workflow does not build the website.

## Deployment prerequisites

Before XSYNC-19 provisions anything:

- A passing `xenon-readiness-report` for the revision to deploy, and the website
  commits it names or later ones.
- The managed service's configuration from [deployment.md](deployment.md#managed-accounts),
  with `XENON_REGISTRATION` unset so sign-up stays closed, and secrets set by
  reference.
- The evidence [deployment.md lists before launch](deployment.md#evidence-before-launch).
