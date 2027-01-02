# Maestro Instrumentation: GitHub Action

Wire [Maestro](https://oteligence.com) into your CI/CD so every JAR build is
instrumented with your **locked** observability rules (server-side, deterministic)
and the resulting extension JAR and configs are emitted for `docker build`, beside the
upstream OpenTelemetry agent you download for the OTel version picked in the wizard.

This is the client for **Step 6** of the Maestro flow. The whole instrumentation
pipeline (bytecode scan, cross-service graph, scoring, ByteBuddy hooks, config
resolution) runs on Maestro; this Action is a thin orchestrator.

> **Status: v0 pilot.** Single JAR per invocation; happy-path + retries + staleness
> warning. See [Limitations](#limitations).

## Quick start

1. In the Maestro wizard, **lock** the target environment (Step 5 -> Save & Lock).
2. Create an **API key** on the wizard's CI/CD step and add it to each service repo as the
   `MAESTRO_API_KEY` GitHub Secret. The key works only for that project (and for one environment of it, if it was made for one); a run that names another project or environment is refused.
3. Add the step to your deploy workflow **after** `mvn package`:

```yaml
# .github/workflows/deploy.yml  (in each service repo)
jobs:
  build-and-deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-java@v4
        with: { distribution: temurin, java-version: '17' }
      - run: mvn -B package -DskipTests

      - id: maestro
        uses: Oteligence-Inc/maestro-action@v0
        with:
          api-key: ${{ secrets.MAESTRO_API_KEY }}
          api-url: 'https://prod.api.oteligence.com'  # hosted Maestro; a private-cloud install uses its own
          # trusted-api-host: 'maestro.example.internal'  # a private-cloud install names its API host here
          project: 'banking-app'                # same across all service repos
          service: 'fund-transfer-service'      # this service's name in Maestro
          environment: ${{ github.ref == 'refs/heads/main' && 'prod' || (github.ref == 'refs/heads/staging' && 'staging' || 'dev') }}
          jars: 'target/*.jar'

      # Assemble otel/ for the image: the upstream agent, this service's extension JAR, its config
      - env:
          OTEL_AGENT_VERSION: '2.34.0'          # the OTel version picked in the wizard for this lock
          EXT_DIR: ${{ steps.maestro.outputs.extension-dir }}
          ENV_TAG: ${{ github.ref == 'refs/heads/main' && 'prod' || (github.ref == 'refs/heads/staging' && 'staging' || 'dev') }}
        run: |
          mkdir -p otel/extensions
          curl -fsSL -o otel/opentelemetry-javaagent.jar "https://github.com/open-telemetry/opentelemetry-java-instrumentation/releases/download/v${OTEL_AGENT_VERSION}/opentelemetry-javaagent.jar"
          cp "$EXT_DIR/fund-transfer-${ENV_TAG}-extension.jar" otel/extensions/   # this service's only; the bundle holds every service's
          test -n "${{ steps.maestro.outputs.config-path }}" && cp "${{ steps.maestro.outputs.config-path }}" otel/javaagent.config
          docker build --build-arg OTEL_DIR=otel -t myapp:${{ steps.maestro.outputs.locked-version }} .
```

Deploy the `collector-config-path` file to your OpenTelemetry **Collector**, not into
the app image.

## Inputs

| Input | Required | Default | Description |
|---|---|---|---|
| `api-key` | yes | none | Maestro API key. **Use a GitHub Secret**, never inline. |
| `project` | one of `project` / `project-id` | none | Project name (e.g. `banking-app`) or `proj_` UID. |
| `project-id` | one of `project` / `project-id` | none | Project UID. Wins over `project` when both are set; a name that disagrees is warned about and ignored. |
| `org-id` | no | none | The id of the organization to act for (`org_...` on hosted SaaS, a UUID on a private-cloud VM). Needed only when the API key is not scoped to a project and its owner belongs to several organizations; the token exchange refuses such a key without it. |
| `service` | yes, except for `check-only` with a `.maestro/check.yml`, and for `report-deploy` | none | The name the environment registers this service under: the analysis's name for the JAR (its `spring.application.name`, else the JAR's file name without its version), or, for one of two JARs that share that name, the file-derived name the wizard registered it under. A run whose input the environment's latest lock does not register fails and lists the names it does. A run warns when the analysis keys the JAR differently from the key the lock recorded for the registration (the build may then carry none of its locked methods), or, under a lock that recorded none, when the analysis names it differently. |
| `environment` | yes, except for `check-only` with a `.maestro/check.yml` | none | Target env: `dev` / `staging` / `prod` / custom. |
| `jars` | yes, except for `check-only` and `report-deploy` | none | Glob to the JAR, WAR or EAR (e.g. `target/*.jar`). An EAR is read as one service. When it matches several files, those a build leaves beside the runnable JAR (`original-*` from Maven shade, `*-plain` from Gradle Boot, and `*-sources`, `*-javadoc` and `*-tests` JARs) are set aside and named in the log; exactly one file must remain. |
| `api-url` | yes | | The Maestro API this run talks to: `https://prod.api.oteligence.com` for hosted Maestro, or your private-cloud install's address. It must be `https://` in every case; a private-cloud install serves plain HTTP out of the box, so put a TLS terminator in front of it. The storage URLs it signs for uploads and downloads must be `https://` too. A host outside `*.oteligence.com` must also be named in `trusted-api-host`. |
| `trusted-api-host` | no | | A private-cloud install's API hostname, such as `maestro.example.internal`: no scheme, port or path. The Action then accepts `api-url` on that host and refuses every other, an `*.oteligence.com` host included. Leave it unset for hosted Maestro. |
| `timeout-seconds` | no | `300` | Max wait for each Maestro job. An analysis of a large application can take longer than the default. |
| `fail-on-warnings` | no | `false` | Fail the step if this run made peer services stale. Drift from the lock never fails the step. |
| `skip-generate-on-inactive` | no | `false` | When the subscription is inactive (402), skip generation, set `generated` to `false` and let the pipeline continue without a new extension, instead of failing the step. |
| `skip-on-removed-service` | no | `false` | When this service is no longer in the environment's lock, skip generation, set `generated` to `false` and let the pipeline continue, instead of failing the step. Off, a removed or mistyped service fails with a message. |
| `signing-public-key` | no | | The Ed25519 public key your Maestro platform signs builds with: its PEM, or the base64 of its X.509 SubjectPublicKeyInfo. Set, the step fails unless the build carries a statement this key signed (see *Verifying the download*). Unset, a signed build is reported as `not-checked` and an unsigned one as `unsigned`. Take it from your own records, for example a repository variable, never from the Maestro server; a private key is refused. |
| `collector-validate` | no | `false` | `true` runs the collector's own `validate`, check-only, on each whole collector configuration the log policy check finds (a collector file, an `OpenTelemetryCollector` resource, a ConfigMap string; a Helm values fragment is not whole), through `docker`: in a container with no network, no capabilities and a read-only filesystem, given only the configuration and a fake Kubernetes service account, and a stand-in value for each environment variable it reads with no default. The image is pulled into the runner's Docker if absent. A refused configuration is a `COLLECTOR_CONFIG_INVALID` warning; the collector's output is never logged. The runner needs `docker`. |
| `collector-image` | no | a collector-contrib release, by digest, that starts every configuration the platform generates | The collector image `collector-validate` runs; anything that is not an image reference is refused. |
| `check-only` | no | `false` | `true` runs only the log policy check (below) over the repository's tracked deployment files and stops: nothing is uploaded, analysed or built, and `generated` is `false`. With a `.maestro/check.yml`, every service and environment it lists is checked against the files it maps to them. |
| `require-signed-build` | no | `false` | `true` fails the step when `signing-public-key` is empty. A workflow variable that is missing in a repository, fork or environment reads as empty, which would otherwise switch the signature check off. |
| `drift-issue` | no | `false` | `true` keeps one GitHub issue per service and environment current with its builds' drift from the lock (see [The drift issue](#the-drift-issue)). Needs `github-token` with `issues: write`. Once the build is registered, a failure to write the issue warns and never fails the step. |
| `github-token` | with `drift-issue` | | The token the drift issue is written with, usually `${{ secrets.GITHUB_TOKEN }}`; the job needs `permissions: issues: write`. |
| `drift-issue-public` | no | `false` | `true` puts method names in the drift issue of a public repository too. Method names come from your bytecode, so by default a public repository's issue carries counts only. |
| `report-deploy` | no | `false` | `true` reports, after your workflow's own deploy step, that this run deployed the build `build-job-id` names to `environment`, and stops: nothing is uploaded or built, and `service` and `jars` are not read. Maestro records it on the environment's trail as your CI's claim and shows it as the environment's Deployed link; it accepts only a completed build it made for that environment, and a repeat of the same run and attempt adds nothing. |
| `build-job-id` | with `report-deploy` | | The build a deploy report names: the `job-id` output of the Maestro step that built what the workflow deployed. |
| `require-deploy-report` | no | `false` | `true` fails a `report-deploy` run when Maestro does not record the report; otherwise the step warns and succeeds, so a deploy is never blocked by its report. |

## Outputs

| Output | Description |
|---|---|
| `generated` | `true` when the build ran and its bundle was extracted. `false` when generation was skipped: the subscription is inactive and `skip-generate-on-inactive` is set, the service is not in the lock and `skip-on-removed-service` is set, or the run is `check-only`. When `false`, `extension-dir`, `config-path` and `collector-config-path` are empty. |
| `extension-dir` | Local dir with the extracted build bundle: the extension JARs and configs, and each extension JAR's generated Java source under `sources/<JAR name without .jar>/`, by package (the agent loads only the `*.jar` files directly in the folder, so the sources do not reach it). It holds every service's extension JAR and config, and no OTel agent JAR: download the upstream agent for the OTel version picked in the wizard. A JAR is named `{service}-{env}-extension.jar`: the service lower-cased, spaces and any character other than a-z, 0-9 or `-` turned into `-`, and one trailing `-service`, `-svc`, `-api` or `-svr` removed; the env the same way with repeated hyphens collapsed. So `fund-transfer-service` in `prod` is `fund-transfer-prod-extension.jar`. When two services reduce to the same name, each keeps its full one, so `order-service` and `order-api` in `prod` are `order-service-prod-extension.jar` and `order-api-prod-extension.jar`; only names that are still the same get a counter, `-extension-2.jar`. Empty when `generated` is `false`. |
| `config-path` | This service's `javaagent.config` from the build. Empty, with a warning, when the lock selects none of its methods or its name matches more than one service. |
| `collector-config-path` | Resolved collector config (deploy to your Collector). |
| `locked-version` | The locked version applied (e.g. `22`). |
| `jar-sha` | SHA-256 of the uploaded JAR. |
| `job-id` | Maestro build job ID, for audit. |
| `build-record` | How the build's files stand against the record of its inputs: `recorded` (the first build of these inputs) or `matched` (an earlier build of the same inputs produced the same files). Empty when `generated` is `false`. The Action refuses every other outcome. |
| `log-policy-check` | The log policy check's outcome: `passed`, `warned` (findings the environment's mode allows), `failed`, `off` (the environment's check is off) or `not-run` (the workspace is not a git checkout). |
| `log-policy-findings` | How many findings the log policy check reported. |
| `deploy-report` | A `report-deploy` run's outcome: `recorded`, `already-recorded` (this run and attempt reported it before) or `refused`. |
| `build-signature` | `verified` (the build is signed by `signing-public-key`), `not-checked` (it is signed, but `signing-public-key` is not set) or `unsigned` (the platform holds no signing key). Empty when `generated` is `false`. With `signing-public-key` set, every outcome but `verified` fails the step. |

## What it does (the 9-step flow)

1. Exchange the API key for a short-lived JWT (`POST /api/auth/cli/token`). A `check-only` run resolves the
   project, runs the log policy check for each service and environment, and stops here.
2. Resolve the project UID + the env's **locked config** and locked-version UID, then run the environment's
   **log policy check** over the repository's deployment files (below), before anything is uploaded.
3 to 5. Pick the JAR (`pickJar`: of several matches, set aside the files a build leaves beside it), upload it (referencing each other service the lock holds by the artifact the environment registers for it now,
   read from `GET .../envs/{env}/services`, or by SHA for a registration that has none) and confirm.
6. Submit `MULTI_JAR_ANALYSIS` (re-applies locked rules; refreshes the cross-service
   staleness signatures), then `MULTI_JAR_EXPLORER_BUILD` (generates the extension from
   the locked selection: every entry except an auto-recommended SKIP one and a
   `user_removed` one; a SKIP row the user ticked is built, as the wizard builds it).
   The build names its project and environment, so job-manager holds it to that environment's lock, and the
   `service` it registers the JAR under, so Maestro knows which build last deployed each service.
   Before polling the build, the Action reports its **drift** from the lock (below), so a build that then fails
   still says how its inputs drifted.
7. Poll each job to completion. A job that fails names Maestro's reason for it in the step's error (for example
   `The build could not be recorded. Try again, or contact support if it keeps failing.`), else points at the
   dashboard. Once the analysis completes, and before the Action submits the build, it emits a **`::warning`** per
   kind of class or embedded library the analysis left out of the JAR (one it could not read, parse, or read for its
   Java version), such as `The analysis left part of order-service out: 1 class could not be parsed and is not
   analysed: com/acme/Broken.class.`, and one per tracer the service bundles beside the agent (Micrometer's
   OpenTelemetry bridge under Spring Boot's tracing, the OpenTelemetry Spring Boot starter, or Quarkus's
   OpenTelemetry extension), such as `Before you deploy order-service: This service bundles Micrometer's
   OpenTelemetry bridge, ...`, naming the setting that turns that tracing off, and one per kind of certificate trust
   the service sets itself (its own trusted certificates, which a JDK update that distrusts an authority does not
   reach; trust of every server certificate; a certificate for any host; self-signed certificates), naming where. The
   step still succeeds;
   `fail-on-warnings` does not apply to these.
8. Download + extract the bundle and configs -> step outputs.
9. Verify the download against the build's record and, with `signing-public-key` set, its signature (below), then
   register the JAR's SHA for this `(env, service)` (silent; the lock is unchanged).

This is the build run. Two other runs share the Action and stop early: `check-only` (step 1, then the log policy
check) and `report-deploy` (step 1, then one deploy report; see *Reporting the deploy*). They are exclusive: setting
both is an input error.

## Verifying the download

Maestro records every build: one record per set of build inputs (the application JARs the build read, the lock as
built, the analysis it read, the environment and its overrides, the Java and OpenTelemetry lines, the debug window
verify keys the extension carries, and the platform's build code and JDK), holding the SHA-256 of every bundle file a rebuild reproduces. The first build of a set of inputs
writes the record; it is never changed, and every later build of the same inputs is held to it.

Before it registers anything, the Action checks that the record names the JAR this run uploaded and binds it to the
service the analysis made of that JAR, and that every file it extracted, the sources under `sources/` included, and
both configs it downloaded hash to the record. `build-annex.json`, `lock-record.json`, `summary.html` and
`SUMMARY.txt` name the build job, the project or the lock version, and `build-statement.json`,
`build-statement.sig` and `provenance.intoto.json` sign the record, so those seven are outside the record and not
checked against it. The
step fails, and removes what it downloaded, when:

- the build's files differ from the record of the same inputs (the platform could not reproduce the build; run the job
  again, and contact support if it keeps happening);
- a downloaded file's bytes differ from the record, a file is in the download but not in the record, or a recorded
  file is missing;
- the record does not name the uploaded JAR, binds another JAR to this service, or binds none to it (also when the
  analysis could not be read, so the Action cannot name the service), or there is no record or the record has no
  bindings (a Maestro server older than either says so in its own message);
- the record covers one of the seven files above (a server newer than this action; update the action);
- the bundle holds a link, an empty folder, or a file in a folder the record does not hold.

A download that stops part way (a signed URL refused, a bundle that does not extract) also leaves no files behind.

**What it shows:** the files are the bytes the build produced, unchanged in storage or in transit, and, when the
output is `matched`, that a rebuild of the same inputs reproduced them. **What it does not show** on its own: it
trusts the Maestro platform that both builds the files and serves the record; a build whose Maven output differs on
every CI run reads `recorded` each time, since its inputs differ.

### The build's signature

A Maestro platform whose job processor holds a signing key (`OTELIGENCE_MAESTRO_BUILD_SIGNING_KEY`) signs every
Maestro build: the bundle carries `build-statement.json`, which names the key (`signingKey`, `sha256:` and the
SHA-256 of its X.509 SubjectPublicKeyInfo), the organization the build was made for (`organization`: one key signs
every organization's builds, so this ties a statement to one; this step does not compare it with your own organization), the record's inputs digest, the application JARs, the upload bound to each
service, the lock version the build was made from and the SHA-256 of every file the record covers, and
`build-statement.sig`, the raw Ed25519 signature over those exact bytes. A rebuild of one lock under one key states and
signs the same bytes. A signed bundle also carries `provenance.intoto.json`, the same build as a standard
attestation: a DSSE envelope over an in-toto Statement whose subjects are the files the statement covers, by name and
SHA-256, with a SLSA provenance v1 predicate naming the organization, the lock version and the build's inputs, signed
by the same key. The private key is held by the job processor and by the platform's operators and pipelines that
can read the secret it is stored in, never by the server that answers this Action or by storage, so a server or storage
that changes a file and its record entry together cannot also make the signature verify.

With `signing-public-key` set, the step also fails, and removes what it downloaded, when:

- the bundle carries no statement or no signature (the platform holds no signing key, or the download was altered);
- the statement names another key, or the signature does not verify with this one (a statement or signature altered);
- the statement's inputs digest, JARs, bindings or files differ from the record the remaining checks use;
- the statement names another lock version than the one this run built, or a schema this action does not know;
- the bundle carries `provenance.intoto.json` and it does not verify with this key, or it names other files, another
  organization or another lock version than the statement. A bundle without one is not refused for it: the statement
  already vouches for every file.

Without it, the Action reports the signature and checks nothing about it; `require-signed-build: true` makes an
empty key an error instead.

**What the signature shows:** the files are the bytes a job processor holding the key built from the inputs its
statement names, so storage or a server that rewrites a file and its record afterwards is caught. **What it does not
show:** that those inputs are the lock you made. The lock, the analysis and the uploads reach the job processor
through the platform, and the lock version the Action compares is the one the server reports, so a compromised
platform can still have a genuine build made from inputs of its choosing. The four files outside the record
(`build-annex.json`, `lock-record.json`, `summary.html`, `SUMMARY.txt`) are not signed either.

### Hosted Maestro's signing key

Hosted Maestro (`https://prod.api.oteligence.com`) signs every Maestro build with this key. Store it as a repository or
organization variable, pass it as `signing-public-key` and set `require-signed-build: true`:

```
-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEALxYLFYcFT9GuOpiNpwHl4vfzOyeDb+mR7JvaiR2AqlU=
-----END PUBLIC KEY-----
```

Its fingerprint is `sha256:b6eabd79f03de114223907189d5e63463652126be4f5e0a657859a8ae57192b5`, which Maestro's Help
also shows. Check a copied key against it with
`openssl pkey -pubin -in key.pem -outform DER | openssl dgst -sha256`. A private-cloud installation signs with its own
key: print it on the VM with `python3 bin/build_signing_key.py public compose/.env`.

To check a bundle by hand, from the folder it was extracted to, with the public key in `signing-public-key.pem`
(OpenSSL 3, which reads raw Ed25519 input with `-rawin`):

```bash
openssl pkeyutl -verify -pubin -inkey signing-public-key.pem -rawin -in build-statement.json -sigfile build-statement.sig
jq -r '.files | to_entries[] | "\(.value)  \(.key)"' build-statement.json | sha256sum -c -
```

The first prints `Signature Verified Successfully`; the second prints `OK` for each file the statement covers (on
macOS, `shasum -a 256 -c -` in place of `sha256sum -c -`). The two configs the Action downloads separately are in the
bundle too, under their bundle names, and so is each extension JAR's CycloneDX SBOM, `sbom/<extension>.cdx.json`,
which the statement covers like any other file. Then list every file the statement does not name, in bash:

```bash
export LC_ALL=C
comm -13 <(jq -r '.files | keys[]' build-statement.json | sort) <(find . -type f ! -name signing-public-key.pem | sed 's|^\./||' | sort)
```

It prints only `SUMMARY.txt`, `build-annex.json`, `build-statement.json`, `build-statement.sig`,
`provenance.intoto.json`, `summary.html` and, for a build from a lock, `lock-record.json`. Any other name is a file the
build did not make. `LC_ALL=C` matters:
`comm` compares in the locale's order and reports every line when that differs from `sort`'s.

Any file the statement covers can also be checked with stock tooling against the provenance attestation, for example an extension JAR
with cosign (the platform publishes no transparency-log entry, hence `--insecure-ignore-tlog`):

```bash
cosign verify-blob-attestation --key signing-public-key.pem --insecure-ignore-tlog --type slsaprovenance1 \
  --signature provenance.intoto.json <extension>.jar
jq -r .payload provenance.intoto.json | base64 --decode | jq .predicate.buildDefinition.externalParameters
```

The first prints `Verified OK` when the key signed an attestation naming that file's exact bytes. It does not read
which organization or lock the build was for; the second prints both, with the environment and the agent line, to
compare with your own. No SLSA level is claimed.

Before step 9 registers the JAR, the Action calls `GET .../staleness` and emits a **`::warning`** naming any
**peer** services this run's analysis made stale along with this run's own service (so they can be re-built). This is the only
staleness signal that reaches CI/CD-only users.

Each run is also kept as a CI run on the project's CI/CD tab: the Action records it in progress once the project
is resolved and the environment's lock includes the service, and completed with its outcome at the
end. The Action's post step, which GitHub runs after the job's other steps, closes a run that was left
open: as **cancelled** when the run was cancelled or stopped by a `timeout-minutes` before the Action
finished, or with its real outcome when the final record did not reach Maestro. It re-authenticates
with the same API key. Recording the CI run is best-effort and never fails the step.

## Reporting the deploy

The build step does not know whether your workflow deployed what it built. To show the environment's Deployed link
on the cockpit, add a second Maestro step after your own deploy step:

```yaml
      - id: maestro
        uses: Oteligence-Inc/maestro-action@v0
        with:
          api-key: ${{ secrets.MAESTRO_API_KEY }}
          project: banking-app
          service: fund-transfer-service
          environment: prod
          jars: target/*.jar
          api-url: https://prod.api.oteligence.com
      # ... your deploy step ...
      - uses: Oteligence-Inc/maestro-action@v0
        with:
          api-key: ${{ secrets.MAESTRO_API_KEY }}
          project: banking-app
          environment: prod
          api-url: https://prod.api.oteligence.com
          report-deploy: true
          build-job-id: ${{ steps.maestro.outputs.job-id }}
```

The report names the build and this run (repository, run id and attempt, commit, workflow and the run's link). Maestro
records it on the environment's trail as your CI's claim, never as its own observation, and accepts it only for a
completed build it made for that environment: another environment's build, a build still running or a job id it
never issued is refused. Only an API key reports a deploy. A repeat of the same run and attempt adds nothing; a
re-run is a new attempt and a new row. A refusal warns and the step succeeds, unless `require-deploy-report` is
`true`.

## Cross-service staleness

When this service's change alters the cross-service call graph, peer services' deployed
extensions can become **stale**. The Action surfaces that as a workflow warning:

```
This run changed the cross-service graph and made these peer services stale:
order-service. Once this service's JAR is registered, re-run each one's CI to refresh its instrumentation.
```

The analysis reads each service the lock holds at the JAR the environment registers for it now (its deployed build),
not the one the lock recorded, so a peer is stale when its deployed extension was built before a change to the calls
between the two. The warning names a peer only when this run's analysis changed both the peer's signature and this
service's own, so a peer stale from another service's change is never blamed on this run. A service's own extension
counts as current only once its run registers the build, and a peer's mark clears when its own run registers after
this one.

Set `fail-on-warnings: true` to make that a hard failure instead. The check runs before the JAR is registered, so a
run it stops leaves the environment's registered JAR as it was, and its failure says so. Running the workflow again
registers it: the second run's analysis recomputes the same signatures, which keep the first run's job, so it
blames no peer. Another service's analysis in between can change them again, and the run then names the peers once
more.

## Drift from the lock

job-manager compares the build's analysis with the lock's own analysis when the build is submitted, and the
Action reports the result for the service it built. A **`::warning`** names, with job-manager's full count, the
methods the analysis newly recommends that the lock does not hold, and the locked methods no longer in the JAR or no
longer instrumentable, for example:

```
Drift against lock v4 in fund-transfer-service: 1 method(s) the analysis now recommends are not in the lock:
fund-transfer-service::org.example.TransferAudit.record. Lock again to add them, or leave them out.
```

When the analysis engine or the goals changed since the lock, the warning says a new recommendation may come from
them rather than the JAR. A service the lock's analysis held methods for and this build's analysis holds none for is
named in a warning. Other services' drift is one count line, and their own runs name it. A run with no drift prints
`No drift against lock vN.`; one built from the lock's own analysis, or one job-manager could not compare, says so
as information, and one whose analysis was not made from this build's JARs says so in a warning. Drift never fails
the step: `fail-on-warnings` applies to peer staleness only, and the build is still the lock's.

For an analysis by an engine too old to say which of its choices to look at first, the platform holds the
recommendations back (a `recommendedHidden` drift) and job-manager sends none: the warnings, the drift issue and the release note name only the locked methods gone, the drift issue has no
recommended column, and the engine and goals sentences, which explain a recommendation, are left out. "No drift" and
an issue such a build closes say that recommendations are not shown, so none are named, and the release note says
nothing of them. The first build after one of those, once its own recommendations show, says they were not compared, since
the previous build's were not shown (unless that build was of the lock's own analysis, which has none to hide).

### The drift issue

With `drift-issue: true` and a `github-token`, the Action keeps one issue per service and environment in the
workflow's repository, labelled `maestro-drift` and found again by a hidden marker naming the project, environment and
service. It covers this run's own service only: each peer's drift is reported by that peer's own run.

- After the build is registered, a build that drifts opens the issue: a table of the methods the analysis now
  recommends that the lock does not hold, and the locked methods no longer in the JAR, each with job-manager's full
  count and at most ten names. It also says when the analysis engine or the goals changed since the lock, since a new
  recommendation may then come from them rather than the JAR. When the drift names no recommendation, or job-manager
  marks it `recommendedHidden`, the table has only the locked-methods column, and those two sentences and the invitation
  to lock again are left out.
- A drift may hold only methods the analysis newly recommends, so a newer analysis engine can open the issue with the
  same JAR. It closes with the next build after a lock takes them in, and a lock made from a newer analysis settles
  those you leave out.
- Each later build of the service rewrites its body, and adds a comment only when the drift changed (the lock
  version, or any method named; where names are left out, only the counts).
- A build that shows no drift comments and closes it; a later drift opens a new one.
- An issue a person closes as not planned stays closed until the drift changes.
- If two runs each opened one, the next run keeps the oldest and closes the others as its duplicates.
- A build job-manager could not compare, a run that stops before registering, and a `pull_request` run leave it as it
  is.

Method names come from your bytecode, so in a public repository the issue carries counts only unless
`drift-issue-public` is `true`. The run log still names this service's drifting methods, as it does without
`drift-issue`. GitHub keeps an issue's earlier bodies in its edit history, so names an issue showed while the repository was
private stay there after it goes public. Add `issues: write` to the job's permissions, beside the ones it already has:

```yaml
permissions:
  contents: read
  issues: write
```

and give the step `github-token: ${{ secrets.GITHUB_TOKEN }}`. A missing `github-token` with `drift-issue: true` is an
input error that fails the step before anything uploads. The token is masked, and a refusal from GitHub warns with
its status only; once the run reaches the issue, it never fails the step.

### Release note

With the drift, job-manager works out the build's release note: what changed since the service's previous build in
the environment whose JAR was registered. The Action prints it as one **`::notice`** after it submits the build:
the methods and span attributes the lock added or removed, the locked methods the JAR no longer has with the spans the
previous build's inventory lists for them, how many new sensitive log statements the drift names, the CI log policy
check's findings the previous build's check did not have, and the methods the analysis newly recommends (scoring
output, built only once you lock again). Where the project declares critical flows on the Governance page, it also
names, by business name, the declared flows the methods gone and newly recommended are on. A list a build's drift did not compare, or that the drift names only in part,
is said so rather than guessed. A rebuild with nothing changed prints `Release note: no change since build <job> (lock
vN).`, and a service with no earlier registered build says there is nothing to compare with. The note never fails the
step. The same note is on the build's row of the environment's timeline on the Governance page.

### New sensitive log statements

With the drift, job-manager names the log statements the build's analysis reads as sensitive, for the service the run
built, that the analysis of that service's newest completed build in the environment did not hold, or the lock's
analysis before any. A **`::warning`** says which it compared with and lists where each statement is (class, method,
line, level), never what it logs:

```
New sensitive log statements in fund-transfer-service, not in its last completed build: 1:
org.example.TransferAudit.record line 42 (DEBUG). Each logs a value that reads as sensitive; check what it writes
before it ships.
```

The analysis keeps no message text, so a statement is known by its class, method, level, logger and the names and
origins of the values it logs: moving it to another line is not new, and two statements alike in all of those are one.
Each run compares with the last build that completed, so a statement is named by the first run that holds it, and again
if it is removed and then restored. Another service's runs never change this service's baseline. A service neither a
completed build nor the lock's analysis recorded statements for is not compared, and says so as information. It never
fails the step.

## The log policy check

Before it uploads anything, the Action reads the environment's log policy rules from Maestro
(`GET .../envs/{env}/ci-rules?service=...&versions=<each it reads>&lockedVersionUid=...`, the lock this run builds, at the highest
rule-set version Maestro holds of those this Action reads, refused with `CI_RULES_VERSION_UNSUPPORTED` where the environment
fails a build on an error and that version leaves out a rule of that severity) and checks
the repository's tracked deployment files against them: YAML (Helm values, Kubernetes manifests, compose files),
Dockerfiles, `.env` files and `.properties` files, each split into lines at CRLF, CR or LF. A `.properties` file is
read as ISO-8859-1, as Java reads it, escapes (`\u0044`) included; any other file is UTF-8, read past a byte order
mark. A YAML file that is not valid UTF-8 is named and not read, as the YAML readers refuse it; a Dockerfile or `.env`
file that is not is named and read as ISO-8859-1, since BuildKit and compose still apply its settings. It reads environment variables and their Spring and OTel property names as one name
(`LOGGING_LEVEL_ROOT` is `logging.level.root`), a Kubernetes `env` entry, a compose `environment` list or map, a
kustomize generator's `literals`, a ConfigMap's or Secret's `data` keys (a one-word variable such as `DEBUG` included), `-D` and `--` arguments on a
command line and in each element of an exec-form command (`["sh", "-c", "java -D..."]` too),
`JAVA_TOOL_OPTIONS` / `JAVA_OPTS` / `JDK_JAVA_OPTIONS` / `_JAVA_OPTIONS` / `CATALINA_OPTS`, and the JSON in
`SPRING_APPLICATION_JSON`. Every value of a Secret's `data` is base64, decoded before it is read (ignoring CR and LF,
as Kubernetes does); one that is not base64, or not text, sets nothing. A Spring config file a ConfigMap's `data` or a
Secret's `data` or `stringData` carries under a key ending in `.yaml`, `.yml` or `.properties` (`application.yaml: |`)
is read as that file, from the bytes a mounted copy holds (a `.properties` file as ISO-8859-1, as Spring reads it): a
literal block's settings at their own lines, any other value's at its key's line. YAML anchors, aliases and `<<` merge
keys (`!!merge <<` too) are followed as YAML defines them, a key the mapping sets itself winning over a merged one, up
to 10000 nodes of alias expansion per file; a mapping that merges itself, which compose and kubectl refuse, is read
to 64 levels of merging and named. An alias to an anchor not defined before it, or an anchor name holding anything but
letters, digits, `_` and `-`, makes the document not valid YAML, as yaml.v3 and kubectl find it. A flow collection
(`[...]`, `{...}`) or a quoted value continued on lines indented no deeper than its key is read, as Kubernetes, compose
and Spring read it, unless one of those lines is a document marker (`...`). A document that follows `...` without its own
`---` does not parse, as yaml.v3 finds it, and after a document that does not parse the rest of its `---` section is
not read. A `.properties` line is split into key and value as Java reads it. A
Dockerfile's `# escape=` directive is honoured when it stands among the directives BuildKit knows at the top of the
file, and an exec form holding anything but strings is named, since Docker runs it in a shell. Whitespace is what Go's
`unicode.IsSpace` reads as whitespace, except that a command line splits at ASCII whitespace only, as the JVM splits it. A Helm template's
actions are removed before its YAML is read, keeping its line numbers, and a value written as a template, `$VAR` or
`@name@` fails every test except `any`. It never reads an untracked file, a link, `.git`, `.github`, `.o11y` (the CLI's project link), `node_modules`,
`target`, `build`, `dist`, `vendor`, `.maestro` (the mapping, below, is read as the mapping), `src/test` or
`src/main/resources` (the packaged configuration, which Maestro's analysis reads from the JAR), or an example env file (`.env.example`, `.env.sample`, `.env.template`); a
mapping's own paths (below) are read wherever they point, `.git` aside. A file over 1 MiB, one holding a NUL byte,
and one past 20000 settings or 64 levels of YAML nesting are named, and the rest of the repository is read. The
repository's own git config cannot run an fsmonitor command during the read. The Maestro CLI's `maestro check` reads
every file the same way: the two hold copies of one set of extraction cases
(`tests/fixtures/ci-rules/extraction-cases.json`) and report the same findings on each.

A line in those files that starts the JVM with a JDK AOT cache (`-XX:AOTCache=`, `-XX:AOTCacheOutput=` or
`-XX:AOTMode=` other than `off`, outside a comment) gets a notice on that line naming the flag, never its value: on JDK 25 the
cache does not work with the agent today (a training run with agent 2.33.1 attached fails on Linux, and a cache trained
without the agent is rejected when it is attached), so start the service without the cache while the agent is attached. A notice is not a finding: it never changes the check's outcome, and an environment whose
check is off still gets it for the files the check would read. `maestro check` prints the same notes; the two hold
copies of one case file (`tests/fixtures/ci-rules/aot-cases.json`).

A line that starts a Java agent not named as the OpenTelemetry agent (a `-javaagent:` whose path does not name `otel` or
`opentelemetry` as a word, outside a comment) gets a notice naming the agent's file: another agent can export the same
telemetry again or change what the agent records. So does each `otel.javaagent.extensions` entry not named as a
bundle's extension (a name ending `-extension.jar`, or `-extension-2.jar` where names repeat, `extension.jar`, or
one naming `oteligence`), naming its file, and an entry that is not a `.jar`, which the agent reads as a directory and
loads every JAR directly in. The OpenTelemetry agent or the bundle's extension under another name is noticed too, and
is fine. A name that is not a plain file name is not shown, and an entry or a path a template fills in is skipped. These notices behave as the AOT cache notice does, and
`maestro check` prints the same notes from one shared case file (`tests/fixtures/ci-rules/agent-cases.json`). A log
shipper running on the node rather than in these files is not seen.

The rules come from the environment's lock: a level below the lock's floor, a lowered floor, a logs exporter other
than the lock's, debug switches (Spring's and the agent's), a logging file chosen at deploy, the loggers endpoint
exposed, a logs endpoint or a declarative config file set, SQL sanitization off or query parameters captured, a setting
that copies message headers or log attributes, and, since rule set version 6, their newer names and the settings that copy
baggage, RPC metadata, request parameters, query text, the signed-in user, a job's own values or the command line, a
vendor's own log forwarding switched on and the structured-attributes pin the bundle writes set again (rule set version
3: New Relic's in-agent forwarding, Elastic APM's `log_sending`, Sentry's logs, the Datadog Agent's container log
collection as its variables or its Helm chart's values),
settings the overrides refuse, and, from the analysis of the locked JAR, a variable its packaged logging reads a
level from and a profile whose packaged level is below the floor. Where the environment names its collectors (an Org
Admin's list on the APM step, rule set version 4), the general OpenTelemetry endpoint set to an address that is
neither one of them nor one of them followed by a path is an error (`ENDPOINT_NOT_LISTED`); a value holding a variable or
command reference (`${...}`, `$(...)`, `$NAME`) is not judged. The bundle's own start command and identity settings are never findings: its collector address always counts
as one of the environment's.

The check also reads collector configurations: a collector file, a Helm chart's `config` values, an Operator
`OpenTelemetryCollector`'s `spec.config` (a mapping or a string) and a string a ConfigMap carries (a `relay` key, or a
file key, which is read once). A generated configuration whose logs pipeline (`logs` or `logs/<name>`) drops
`redaction`, `transform/pii` or `transform/exceptions`, or `redaction/identifiers` where it defines it, is a
`COLLECTOR_LOGS_PROCESSOR_DROPPED` error at the pipeline's line. A configuration that defines or names fewer than two of
the first three and the generator's `redaction/db` and `transform/truncate` is not the generated one and passes: the
front tier (`collector-loadbalancer.yaml`) and, usually, a collector of your own. A generated configuration that still
holds the `batch` processor, which the Collector has deprecated and is to remove, is a `COLLECTOR_BATCH_DEPRECATED`
warning in the file that holds it, at its `logs` pipeline's line (rule set version 5): build again and deploy the new file before upgrading the
Collector past that removal. A Helm values file, or a collector
file without its own receivers and exporters (one layered over another with a second `--config`), is a fragment: it is
judged with the processors every collector configuration in its directory defines, so a `values-prod.yaml` that
replaces the logs pipeline's list without redaction is flagged, and it is not validated. A collector file a Secret
carries is not read for this. A Helm values file that names a pipeline without its processors is not read for it, since the chart and the other
values files supply them; a pipeline in a file that holds any Helm template action, or whose processors are or hold a
placeholder, is named as not checked. With `collector-validate: 'true'`, the collector's own `validate` also runs, check-only, on each whole
configuration (not a values fragment) through `docker` on the runner: in a container with no network, no capabilities,
a read-only filesystem, a fake Kubernetes service account and only the configuration mounted, under `collector-image`.
A stand-in value is set for each `${env:NAME}` it reads with no default, and an empty in-memory directory is given for
each `file_storage` directory it names; one reading through another provider (`${file:...}`) is not validated. The
`docker` client is the first one on an absolute `PATH` entry outside the workspace, run with that `PATH` filtered the same way and only
the variables the client reads (`HOME`, `DOCKER_HOST` and the like), none of the runner's other environment. A configuration it refuses is a `COLLECTOR_CONFIG_INVALID` warning; one it could not
run (no docker, an image that cannot be pulled, a known-good configuration refused, a timeout) is named. The
collector's output is never logged: run `otelcol-contrib validate --config=<file>` yourself to see why. Without the
input, a check that finds collector configurations says how to validate them.

Each finding is printed as its rule, the setting's name, and the file and line, as an annotation on that line
(an `error` for an error-severity rule, else a `warning`), with a table in the job summary. **The Action never
prints a value it read**; a file it cannot parse is named by path and line only. The build carries the result
(the service, the rule set's digest, the total and the first 500 findings), and Maestro records it on the build.

The environment's CI mode decides the step:

| Mode | An error-severity finding | No check (an older Action, or not a git checkout) |
|---|---|---|
| Off | not checked | accepted |
| Warn | reported, the build proceeds | accepted |
| Fail | the step fails before the upload | the step fails before the upload outside a git checkout; an older Action's build is refused (`CI_CHECK_REQUIRED`) |
| Unset, on a production environment | the first checked build records the findings as the baseline; a later build with one not in it fails | accepted |

A warning-severity finding is reported in every mode and never fails the step. A check that lists fewer findings
than it counts (more than 500) fails where the mode enforces.

A finding is the same one when its rule, setting name and file are, so a moved line is not new. Maestro checks the
result's digest against the rules it serves for the build's lock when the build is submitted, and refuses one made
against other rules (`CI_CHECK_STALE`: another environment's rules, or a rule the set no longer holds) where the mode
enforces, and records it otherwise; run the workflow again. The Action asks for the rules of the lock it builds, so a
lock made between the check and the build does not make it stale. The rule set has a version, and an Action that
does not read the one Maestro serves fails loudly rather than check against rules it misreads.

**A repository of deployment files.** A `.maestro/check.yml` says which files deploy which service to which
environment:

```yaml
services:
  - service: orders
    environment: prod
    paths: ["deploy/orders/**", "helm/orders/values-prod.yaml"]
  - service: orders
    environment: staging
    paths: ["deploy/orders/**", "helm/orders/values-staging.yaml"]
```

With it, a build checks only the files mapped to its own service and environment, and a `check-only: true` run
checks every pair it lists and fails after the last if any failed, counting every pair's findings. A mapping that
maps no file to the service and environment, or holds an entry whose paths match no tracked file, is named in a
warning, and fails the check where the mode is Fail or production's default. The file must be tracked, a regular
file inside the repository and at most 64 KiB, and no service, environment or path in it may hold a control
character, and every value is a non-empty string. A path is a glob from the repository's root: `*`, `?`, `**` as a
whole path segment, `[...]` of characters and ranges, and `{a,b}` of literal alternatives. A path that starts with
`!`, an extglob such as `@(a|b)` or any parenthesis, `${`, a backslash escape, `**` inside a segment, a brace holding a
wildcard, a range or no comma, braces that make more than 64 patterns, an unbalanced brace, and a class that holds or
spans `/`, is a POSIX class or is empty are refused, since the CLI would read them otherwise. The mapping is one YAML
document, with no key given twice. Without it, every deployment file is checked.

The files are read as the CLI reads them: a YAML file one document at a time, so a document that does not parse is
named at its first line and the rest are still read, with a directive kept with the document after it, a `%YAML`
version directive ignored (every file is read under one schema) and a plain `yes`, `no`, `on` or `off` read as the YAML 1.1
boolean Spring and Kubernetes take it for; a Helm template comment or
condition that spans lines and stands alone on them removed; an env file's value as compose reads it, a quoted value
up to its closing quote and an unquoted one up to a ` #` comment. A check-only run outside a git checkout fails where the
mode is Fail or production's default, and is `not-run` otherwise.

## Troubleshooting

| Message | Cause / fix |
|---|---|
| `API key is invalid or has been revoked` | Create a new key on the CI/CD step of the project's instrumentation, or under Manage Account > API Keys, and update the `MAESTRO_API_KEY` secret. |
| `git is not installed, and the check reads tracked files only` | The job runs in a container without git. Install git in the image, or in a step before `actions/checkout`. |
| `git could not list the repository's files (...)` | The log policy check could not read the checkout, for the reason in brackets. Check the repository out again with `actions/checkout`. |
| `Job ...: its status could not be read (...); asking again` | Maestro or the network did not answer while a job ran. Nothing to do: the job runs on, and the Action keeps asking until `timeout-seconds` is up. |
| `Maestro refused this API key: Your account belongs to no organization` | The key's owner is in no organization (403 `no_organization`). Create or join one in Maestro, create a key there, and update the `MAESTRO_API_KEY` secret. |
| `Maestro refused this API key: This API key belongs to an organization you are no longer in` | The key's owner left the key's organization (403 `key_org_left`). Rejoin it, or create a key in the organization the owner is in now and update the secret. |
| `The member who owns MAESTRO_API_KEY has the Reader role` | job-manager and file-service refuse a Reader's writes. An organization admin can make the key's owner a Project Admin, or the secret can hold a key of a member who is one; the next run picks it up. |
| `Env "X" ... was not found` | Check that `environment` names an environment in the project. |
| `Env "X" ... has not been locked yet` | Complete Step 5 (Save & Lock) in the wizard before running CI. |
| `Input required and not supplied: api-url` | Add `api-url` to the step's `with:`. It has no default. |
| `Project "X" is not a project this API key can reach` | A key works only for the project it was made for. Use that project's exact name, or its `proj_` UID. |
| `project-id "X" is not a project this API key can reach` | A key works only for the project it was made for. Copy that Project ID from Maestro, or use its name. |
| `Maestro refused this run: This API key works only for ...` | The run named a project or environment outside the key's scope (403 `key_scope`). Set `project` and `environment` to the ones the key was made for, or create a key for this project on the wizard's CI/CD step. The run's first lines name the key's scope. |
| `API key does not have access to project "X"` | The tenant-projects listing refused the key (401 or 403). Use a key from the organization that owns the project. |
| `Listing this API key's tenant projects returned more than 1000 pages` | The listing never reported a last page. Set `project-id` to skip the name lookup, and report it. |
| `No single javaagent.config for service "X"` | The build has no config for this service: the lock selects none of its methods, or its name matches more than one service. `config-path` is empty. |
| `Service "X" is not part of "env"'s locked config` | The environment's latest lock registers no service by that name. Set `service` to one of the names the message lists, or add the service in the wizard and lock again. |
| `The analysis names this JAR "Y", the name its lock entries and build use` | The lock and build know the service as `Y`. Register it as `Y` in the wizard and set `service: Y`. |
| `matched N files and ... runnable JAR` | Two or more matches remain once the files a build leaves beside the JAR are set aside, or none does; narrow the `jars` glob to one file. |
| `BUILD_LOCK_SUPERSEDED: production environment 'X' builds only from its current lock` | The environment was locked again while the run was in progress, so the build named an older version. Re-run the workflow; it reads the newest lock. |
| `No uploaded artifact ... to reference for <service>.jar` | A JAR the environment's lock recorded is no longer stored, or its stored bytes differ from the lock's SHA-256 ("... with that SHA-256"). Upload that service again in the wizard and re-lock the environment. |
| `Log policy check failed for X in Y` | The environment's CI mode fails a build on the findings printed above it; each names its rule, file and line. Fix the setting, or change the environment's CI mode in Maestro. The same message names the other causes: the repository's files could not be listed, with what to do about it, or `.maestro/check.yml` maps no tracked file to the service and environment. |
| `This Action cannot read the log policy rules` | Maestro serves a rule-set version, or a test, this Action release does not read. Move the Action's pin to the latest release. |
| `CI_RULES_VERSION_UNSUPPORTED` | This Action release reads only rule sets that leave out an error the environment fails a build on, so its check would pass what the policy refuses. Move the Action's pin to the latest release. |
| `CI_CHECK_STALE` | The check ran against rules that are not the ones served for the build's lock now, for example another environment's, or a finding names a rule the set does not hold. Run the workflow again. |
| `CI_CHECK_REQUIRED` | The environment fails a build that carries no log policy check: the Action release predates the check. Use the latest release, which fails the step itself, before the upload, outside a git checkout. |
| `The Maestro step stopped before it finished` | The Action ended without a result, so nothing was built or registered for certain. Run the workflow again, and report it if it repeats. |
| `Job ... still running after Ns` | Raise `timeout-seconds`, or check the job in Maestro. |

## Runner requirements

The action runs on Node 24 (`runs: using: node24`). GitHub-hosted runners provide it. A self-hosted runner needs
Actions Runner 2.327.1 or later, on an OS and architecture Node 24 supports (not macOS 13.4 or earlier, not ARM32).

## Limitations (v0 pilot)

- **One JAR per invocation.** Monorepos: add one step per service, and one `report-deploy` step per deployed build.
- **Backend flag required:** the server must have `maestro.staleness.enabled`
  (job-processor) on for the staleness warning.
- Per-service `javaagent.config` enrichment (`agentConfigContextByService`) from the
  analysis preview is **not** forwarded yet: the locked selection drives the build.
- Deferred to v1: OIDC auth, GitHub Check / Slack surfaces, release automation.

## Development

```bash
npm install
npm run typecheck   # tsc --noEmit
npm test            # jest (HTTP mocked with nock)
npm run build       # ncc bundles -> dist/index.js and dist/post/index.js (committed; what GitHub runs)
```

## CI / workflows

| Workflow | Trigger | What it does |
|---|---|---|
| `.github/workflows/ci.yml` | push / PR | typecheck + test + build, and **fails if committed `dist/` is stale**; scans `package-lock.json` for known vulnerabilities, listing every one with a fixed version and failing on a Critical one |
| `.github/workflows/gitleaks.yml` | PR / push to `main` | secret scan (`Gitleaks CI Scan`, a required check) with the gitleaks binary, pinned by SHA-256: the paid gitleaks-action needs the org licence secret, which a public repository does not receive. `.gitleaks.toml` lets one string through, the example token in a comment of `@actions/core` that the build copies into `dist/` |
| `.github/workflows/pr-description.yml` | PR | the description must answer eight questions about how the change was tested (`PR description`, a required check); the check names any it is missing |
| `.github/workflows/e2e.yml` | manual / nightly | runs the Action via `uses: ./` against hosted dev (project `maestro-action-e2e`, fixture `fixtures/order-service-1.0.0.jar`) and asserts outputs/artifacts |
| `.github/workflows/release.yml` | push tag `v*` | re-test + verify `dist/`, create a GitHub Release, move the floating major tag (`v0` for a `v0.x.y` tag) |

### Test the GitHub layer locally with `act`

`act` runs a real workflow (and the `action.yml`->`INPUT_*` plumbing) without GitHub:

```bash
# 1. install Docker Desktop + nektos/act
# 2. from the repo root (the fixture JAR is committed; the key is any ak_ key scoped to the CicdTest organization's maestro-action-e2e project's dev environment, made in the UI as a CicdTest member, since a GitHub secret cannot be read back)
act workflow_dispatch -W .github/workflows/e2e.yml \
  -s MAESTRO_API_KEY=<ak_ key> \
  -s MAESTRO_API_URL=https://develop.api.oteligence.com
```

### Releasing

`dist/` is committed and run as-is by GitHub, so it must be fresh before tagging:

```bash
npm run build && git add dist/ && git commit -m "build: bundle dist"
git tag v0.<minor>.<patch> && git push origin v0.<minor>.<patch>   # the next unused version; release.yml builds, releases, moves `v0`
```

Customers pin `uses: Oteligence-Inc/maestro-action@v0`. The platform's own `maestro-deploy.yml` workflows pin a
commit SHA instead, so a release also moves them: in each service repo that has one, set
`uses: Oteligence-Inc/maestro-action@<the new tag's commit SHA> # v0.<minor>.<patch>` in a PR on `dev`. From the work
root, `bash platform-overview/scripts/check-shared-pins.sh` prints `behind` for any pin left on an older release, and
every session start repeats it until the pins move.
