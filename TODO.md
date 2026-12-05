# TODO: maestro-action

**Open:** 1 · **Next ID:** 10

Open bugs only. Severities reflect verified impact, not the original audit label.
A ticket is the facet line plus Where, Failure mode (the repro), and Fix. Essays belong in
`README.md`, `CLAUDE_CONTEXT.md`, or a comment next to the code.

Forward-looking only: a finished item is **deleted**, not annotated (git history holds it), and a
partial fix is rewritten as a **narrowed residual**. Numbers are **stable, sparse ids other repos
cite**: never renumber, never re-use a gap. Severity lives in the section heading. The line above is
machine-maintained: run `python3 platform-overview/scripts/check-todos.py --fix-header maestro-action`
from the work root rather than editing it. **The trailing repo name is the scope argument and is
not optional:** unscoped, that command rewrites every register it finds.

    #### 1. One-line problem statement, present tense, naming the symptom

    - **Needs:** decision · **Repos:** maestro-action
    - **Where:** `functionName` in `src/...`, never `file:line`, which drifts on every edit
    - **Failure mode:** what breaks, for whom, and how it would be noticed
    - **Fix:** the concrete change, or **Decision needed:** the closed question with its options

**`Needs`** is what the item waits on, and may list several. `decision` · `approval` · `input` **block**;
`capability` · `upstream` · `vendor` · `ready` queue; `ready` means the item was checked and nothing blocks it. Label any
*mechanism* sentence **PROVEN** / **OBSERVED** / **REASONED**.

**Add:** take `Next ID`, then raise it. **Remove:** delete an entry only once a failure-first test of
its *canonical* scenario passes and the fix's trigger is confirmed to be produced; otherwise rewrite
it as the narrowed residual, keeping its number. Never cite a number from code or a code comment.

Cross-repo items (the `v0` tag move and the pin bump in the platform's `maestro-deploy.yml` copies) live
in `platform-overview/TODO.md`.

---

## MEDIUM

## LOW

#### 9. A leftover registration of this service is told apart from a peer by artifact uid alone

- **Needs:** ready · **Repos:** maestro-action, maestro-validation-kit
- **Where:** `uploadJar` in `src/steps/upload.ts` (the own-JAR set); the kit's `cockpit-estate.py` `upload_jar` mirrors it.
- **Failure mode:** **REASONED** from source. A registration of this service under an old name is skipped only while it holds the JAR this service registers now or the one the lock froze for it. After a re-lock moves this service's frozen JAR, the old name's JAR is referenced as a peer; two uploads then share a display name, the analysis keys them `name@<8 hex>`, and the build can carry none of the locked methods (`registerJarForEnv` warns). An old name registered by SHA with no uid is never skipped. Conversely, a genuine second service deployed from the same JAR as this one (an api and a worker) is skipped while it holds this service's current JAR.
- **Fix:** match the old name by what the analysis keys a service on (the lock entry's `analysisService` or the stored file name) as well as by uid.
- **Options:** (a) skip a registration whose lock entry names the same `analysisService` as this service's entry, or whose file name is this upload's: an Action and kit change, and the twin-service case still needs the uid to differ; (b) refuse the run while a registration holds an old JAR of this service under another name, naming it for removal: an Action change that makes the customer clean up; (c) leave it: it needs a renamed `service` input whose old registration was never removed.
- **Recommendation:** (c) until a customer meets it, then (b), because removing the stale registration is the one fix that also corrects the platform's own whole-environment build, which builds the old name too.
