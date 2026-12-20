# SonarShift (`nightshift-crew`)

**Overnight Autonomous SonarQube & Security Remediation Crew** built for the **WeMakeDevs Night Shift Hackathon** using **Future AGI Omega** (`@future-agi/omega-core`) and **Sonar Tirion** + **SonarQube Cloud (Vortex)**.

SonarShift polls SonarQube Cloud, ranks findings and asks Tirion to make small fixes in isolated Git worktrees. Omega coordinates planning, verification, retries and escalation. The crew opens pull requests for human review and writes a [morning report](./runs/shift-nightshift-6h/MORNING_REPORT.md).

**What verification means here** — Local checks cover tests, secret scanning and patch scope. SonarShift stages new files before scanning and gives the verifier a screened patch of up to 16,000 characters. The configured model receives this source code and Omega checkpoints may retain it locally. The verifier must explicitly approve. Changes to the staged Git tree invalidate approval, and only the reviewed commit is pushed. Vortex readiness is diagnostic. SonarShift checks the SonarCloud GitHub App result on each PR it opens during the shift. It never merges. A passing PR check covers new code and does not prove that a pre-existing finding was resolved. Review the original finding and require the SonarQube check in repository rules before merging.

### Inspect a shift

```bash
npm run nightshift -- dashboard shift-nightshift-6h
# For a new shift, use its own ID in a second terminal
npm run nightshift -- dashboard shift-demo-01 --watch
```

Open the printed HTML file locally. The dashboard lives under the state directory, outside the audit logs. Replay advances through recorded events, while totals and the review queue show the latest snapshot. Watch mode refreshes the export every three seconds until the shift stops. The file includes project identifiers, file names and PR links. It omits raw prompts, process output and log messages.

### Cloud checks and retry policy

- Each successful poll and the final check inspect this shift's PRs with `gh api`. The GitHub account needs read access to pull requests and checks. The integration checks the `sonarcloud` app and a SonarCloud EU details URL with matching project and PR parameters. When GitHub returns no matching check, SonarShift queries `/api/project_pull_requests/list` once per poll. A definitive gate must match the PR number, URL, base, head branch and full commit SHA. GitHub must still report that same open PR head after verification. Only an active matching check is pending. Missing, stale or ambiguous evidence remains unverified.
- A failed check can trigger another Omega thread on the same branch if the issue is still open, the local SHA matches the reviewed PR head and attempts remain. The planner receives previous lessons and Tirion receives up to 20 open PR findings. The retry uses the original per-issue budget. A failure at the end of the shift requires human review.
- Fresh work skips existing local or remote-tracking remediation branches and issues targeting files already touched in the shift. Refresh remote refs before starting. Deferred findings remain open. API outages back off up to five minutes. Hotspot outages are reported separately.
- Use a fresh ID for every new run. Resume retains the original deadline and requires matching model, target, base branch, dry-run and PR settings. An in-flight issue can finish after the deadline. The archived six-hour run is read-only. To exercise hard interruption locally, run `npm test -- tests/workflow-and-crash-recovery.test.ts -t SIGKILL`. The test uses a real child process, SQLite and a temporary Git repository with simulated external services.


---

## Architecture (Omega + Tirion Closed-Loop Integration)

```mermaid
flowchart TD
  n_input(["Issue Input"])
  n_triage_planner["Triage & Remediation Planner (Omega Agent)"]
  n_prepare_branch[["Prepare Isolated Worktree (never touches main)"]]
  n_tirion_solver[["Tirion Headless Worker (Recipe 52 + Sonar Vortex)"]]
  n_verify_gate[["Tests + tirion secrets + Blast-Radius + Vortex Gate"]]
  n_verifier_review["Security Verifier Agent (Omega Agent)"]
  n_evaluate_verdict[["Enforce Hard Verification Policy"]]
  n_publish_pr[["Commit & Open Idempotent PR"]]
  n_escalate_issue[["Safe Cleanup & Honest Escalation"]]
  n_output(["Remediation Result"])

  n_input --> n_triage_planner
  n_triage_planner --> n_prepare_branch
  n_prepare_branch --> n_tirion_solver
  n_tirion_solver --> n_verify_gate
  n_verify_gate --> n_verifier_review
  n_verifier_review --> n_evaluate_verdict
  n_evaluate_verdict -->|"Retry with Verifier feedback (workflowLoopEdge)"| n_tirion_solver
  n_evaluate_verdict -->|"APPROVED"| n_publish_pr
  n_evaluate_verdict -.->|"ESCALATE (fallback)"| n_escalate_issue
  n_publish_pr --> n_output
  n_escalate_issue --> n_output
```

### How Omega & Tirion Work Together
1. **Omega Multi-Agent Workflow (`src/workflow/remediation-workflow.ts`):** Uses `defineWorkflow`, `agentStep`, `toolStep`, `workflowEdge`, and native `workflowLoopEdge` (combining Omega Recipes **39, 41, 45, 46, and 52**).
2. **Tirion as a Supervised Headless Worker (`src/integrations/tirion-worker.ts`):** Omega spawns `tirion --prompt ... --mode build --format jsonl --result-file ... --timeout ...` inside an isolated git worktree with **Sonar Vortex** environment variables (`TIRION_VORTEX_TOKEN`, `TIRION_VORTEX_CLOUD`, `TIRION_VORTEX_ORGANIZATION`, `TIRION_VORTEX_PROJECT`) passed strictly in memory.
3. **Closed-Loop Quality & Security Verification:** Every candidate patch runs:
   - Target repository test suite
   - **`tirion secrets`** local secret scan
   - Deterministic **blast-radius guardrails** (protected `main` branch ban, max files per PR, max diff lines, forbidden paths like `.env` and `.github/workflows/`)
   - **Sonar Vortex** readiness & SonarQube Cloud snapshot tracking
   - **Omega Security Verifier Agent** with Omega's built-in `secretsCheck()` guardrail on all agent stages
4. **Pull-the-Plug Crash Recovery (`SqliteWorkflowRunStore` + `ShiftStore`):**
   - Omega persists every superstep synchronously to SQLite via `createWorkflowCheckpointer({ store, durability: "sync" })`.
   - Run `npm run nightshift -- resume <shiftId>` to skip completed issues and resume an active thread from its last saved checkpoint. An interrupted step may run again. Keep both the shift ledger and local SQLite database.

---

## Verified 6-Hour Overnight Shift Results

SonarShift completed an unattended **`6h 27m 28s`** overnight shift (**`shift-nightshift-6h`**, `2026-12-18T07:42:53Z` → `2026-12-18T14:10:31Z`) against [`ArnavMohan65/nightshift-demo-target`](https://github.com/ArnavMohan65/nightshift-demo-target):

- **Main Repo SonarQube Cloud Quality Gate:** [`PASSED (OK)`](https://sonarcloud.io/summary/new_code?id=ArnavMohan65_nightshift-crew) — **0 Bugs, 0 Vulnerabilities, 0 Security Hotspots, 0 Code Smells, 0.0% Duplication, 89.1%+ Coverage** (unmodified Sonar way Quality Gate; 63 Vitest tests, 94.45% local line coverage, including [Tirion CLI-authored tests](./tests/tirion-cli-worker.test.ts) from session `sess_d030012ea7456b10`)
- **Morning Handover Report:** [`runs/shift-nightshift-6h/MORNING_REPORT.md`](./runs/shift-nightshift-6h/MORNING_REPORT.md)
- **Full 6-Hour Timestamped Logs:** [`runs/shift-nightshift-6h/run.log`](./runs/shift-nightshift-6h/run.log) | [`runs/shift-nightshift-6h/run.jsonl`](./runs/shift-nightshift-6h/run.jsonl)
- **Pull Requests Opened Autonomously:** **9 locally verified PRs** opened during the 6-hour shift ([PR #2](https://github.com/ArnavMohan65/nightshift-demo-target/pull/2) – [PR #10](https://github.com/ArnavMohan65/nightshift-demo-target/pull/10), plus [PR #1](https://github.com/ArnavMohan65/nightshift-demo-target/pull/1) from the initial smoke test), proposing fixes for CRITICAL/MAJOR vulnerabilities (`S5542`, `S4790`, `S2245`, `S5332`), bugs (`S3923`, `S1764`), and code smells (`S6679`), each with regression tests + `tirion secrets scan .` + blast-radius checks.
- **Target outcome:** The target branch ended at `ERROR` with 3 bugs and 6 vulnerabilities. The shift escalated one critical finding. Open PRs are proposals and do not change the target branch metrics.
- **Restart evidence:** The [shift ledger](./runs/shift-nightshift-6h/state.json) records nine completed issues preserved at `10:55:21Z` and no active thread at restart. A separate [integration test](./tests/workflow-and-crash-recovery.test.ts) interrupts a workflow after the simulated Tirion step and checks that resume skips that step using real Omega SQLite checkpoints.
- **Live Self-Healing & Cross-Shift Memory:** Exercised Omega’s `workflowLoopEdge` retry loop (PR #6 passed on attempt 2 after Verifier feedback) and `FileMemoryStore` cross-shift lesson recall across 7 cycles.
- **Transparency Note:** Two simulated developer commits (Wave 1 at `10:09Z` and Wave 2 at `12:15Z`) were pushed to `nightshift-demo-target` during the 6-hour shift to prove real continuous mid-shift detection, SonarQube Cloud scanning, and autonomous remediation across the full window.

---

## Independent Open-Source Benchmark — Real Zod v4.6.7

To prove SonarShift works beyond our own demo app, we evaluated it against an unmodified snapshot of real upstream **[Zod v4.6.7](https://github.com/colinhacks/zod)** (336 files, 5,200-line `schemas.ts`, 2,100+ Vitest runtime tests) mirrored at [`ArnavMohan65/zod-pilot`](https://github.com/ArnavMohan65/zod-pilot) and scanned by [`ArnavMohan65_zod-pilot`](https://sonarcloud.io/summary/new_code?id=ArnavMohan65_zod-pilot) on SonarQube Cloud (no planted bugs).

- **Outcome on `main` (`835dd2e`):** **8 of 9 (`88.9%`)** fixable `src/v4` bugs & smells **confirmed `CLOSED / FIXED`** on SonarQube Cloud reanalysis; Quality Gate **`OK` (PASSED)**; Bugs **`9 → 4`**, Code Smells **`200 → 197`**; **`2,104 / 2,104` Vitest tests passing** across 134 suites (+4 new regression tests added by Tirion).
- **Scoped Execution & Safety:** Used `--issue-keys` allowlist, minimal secret-stripped test isolation (`buildMinimalTestEnv`), cross-shift Omega `FileMemoryStore` lesson recall, and `review-prs --test` merge simulation.

| PR | Issue Key | Rule & Severity | File | Diff | Outcome |
|---|---|---|---|---|---|
| [#1](https://github.com/ArnavMohan65/zod-pilot/pull/1) | `AaKOYPClJ7EgO8WEgFJt` + `...FJ1` | `S7737` MINOR Smell (×2) | `src/v4/core/json-schema-generator.ts`, `to-json-schema.ts` | `+23/-2` | **Merged · Confirmed `CLOSED / FIXED`** |
| [#3](https://github.com/ArnavMohan65/zod-pilot/pull/3) | `AaKOYPBvJ7EgO8WEgFJj` | `S2871` **CRITICAL BUG** | `src/v4/classic/from-json-schema.ts` | `+8/-1` | **Merged · Confirmed `CLOSED / FIXED`** |
| [#4](https://github.com/ArnavMohan65/zod-pilot/pull/4) | `AaKOYPB8J7EgO8WEgFJk` | `S3923` **MAJOR BUG** | `src/v4/locales/he.ts` | `+10/-1` | **Merged · Confirmed `CLOSED / FIXED`** |
| [#5](https://github.com/ArnavMohan65/zod-pilot/pull/5) | `AaKOYPDMJ7EgO8WEgFJ0` | `S8786` **MAJOR ReDoS** | `src/v4/core/util.ts` | `+14/-1` | **Merged · Confirmed `CLOSED / FIXED`** |
| [#6](https://github.com/ArnavMohan65/zod-pilot/pull/6) | `AaKOYPDCJ7EgO8WEgFJw` + `...FJx` | `S4335` **CRITICAL BUG** (×2) | `src/v4/core/schemas.ts` | `+10/-2` | **Merged · Confirmed `CLOSED / FIXED`** |
| [#8](https://github.com/ArnavMohan65/zod-pilot/pull/8) | `AaKOYPDCJ7EgO8WEgFJv` | `S9383` **MAJOR BUG** | `src/v4/core/schemas.ts` | `+18/-1` | **Merged · Confirmed `CLOSED / FIXED`** |
| [#7](https://github.com/ArnavMohan65/zod-pilot/pull/7) | `AaKOYPDCJ7EgO8WEgFJu` | `S6544` MAJOR BUG | `src/v4/core/schemas.ts` | `+39/-2` | **Held (`review-prs`: Hold)** — SonarCloud PR Gate caught `ERROR` (`S6544`) in an extra branch |
| [#2](https://github.com/ArnavMohan65/zod-pilot/pull/2) | `AaKOYPDgJ7EgO8WEgFJ2` | `S1523` CRITICAL VULN | `src/v4/core/compile.ts` | `+19/-1` | **Held (Human Review)** — Added JIT hardening, but `new Function` is intentional in Zod's JIT compiler |

- **Benchmark Disclosures:** One pre-benchmark fixture commit (`4124002`) replaced a third-party URL userinfo fixture in `src/v4/classic/tests/string.test.ts:406` with `example.com` so the unmodified `tirion secrets scan .` scanner could run cleanly; 3 of 137 classic test suites (`redos`, `file`, `to-json-schema`) were omitted due to optional dev dependencies not bundled in the npm package snapshot.

---

## Quickstart

### Prerequisites
- Node.js `>= 22.18.0`
- [Sonar Tirion CLI](https://tirioncode.com) installed (`tirion --version`)
- Git & GitHub CLI (`gh auth login`) for automated PR creation
- Gemini API key (`GEMINI_API_KEY`) and SonarQube Cloud token (`SONAR_TOKEN`)

### Install & Verify
```bash
npm install
cp .env.example .env
# Fill in GEMINI_API_KEY, SONAR_TOKEN, SONAR_ORGANIZATION, SONAR_PROJECT_KEY, TARGET_REPO_PATH
npm run doctor
npm run test:coverage
npm run build
```

### Review existing remediation PRs

When all findings already have branches, refresh the target repository with `git fetch origin` and check that its local base branch is current. Run these commands from SonarShift.

```sh
npm run --silent nightshift -- review-prs
npm run --silent nightshift -- review-prs --local --test
```

Both commands simulate merges against the local base commit in a disposable Git mirror. The default mode queries up to 100 open GitHub PRs, selects same-repository SonarShift heads, and inspects their cloud checks. Their commits must be available locally. The offline `--local` mode uses origin tracking refs and cannot establish current PR or gate status.

Only use `--test` for trusted code. It runs the configured target test command for each clean individual merge in a temporary worktree. The worktree provides filesystem separation, not a security sandbox. Pairwise comparisons check Git conflicts and shared paths. They do not test every combination. Review flags highlight potential changes to pricing, encryption, digests and TLS for human inspection. The command writes Markdown to stdout and never publishes changes.

### Review PRs during quiet cycles

Use `--review-idle` to review existing automation PRs whenever no finding is eligible or the shift reaches its PR budget. New findings and retries retain priority. Add `--test` only for trusted code. Without it the runner inspects merges and cloud checks without executing existing PR code.

For a two-cycle rehearsal with trusted PRs, run the following from the submission repository.

```sh
npm run nightshift -- preflight --review-idle --test
npm run nightshift -- run --review-idle --test --max-cycles 2 --poll-seconds 15 --dry-run --no-pr
```

Preflight accepts matching open automation PRs as maintenance work only when idle review is enabled. A dry run prevents publication but can still call Tirion if fresh issues appear. For a live six-hour run use `npm run nightshift -- run --review-idle --test --duration-minutes 360 --poll-seconds 300`. Use the same review and publication flags on resume.

Each idle poll refreshes GitHub heads, SonarCloud checks and the remote base SHA. Changed commits are fetched into a temporary mirror. Completed checks are saved in the shift ledger. An unchanged base, head and test command reuse that PR's test result, including failed tests. A base or test command change invalidates all test results. The runner repeats pairwise merge checks when the set of revisions changes. A failed refresh marks previous results stale and retries on the next idle cycle.

The dashboard and morning reports distinguish reviewed PRs from newly opened PRs. The log records each review's SHAs, gates and test count. These maintenance checks do not push, merge, or invoke Tirion to change existing PRs. A maintenance-only run may have zero Tirion calls.

### Check readiness before a live shift

Run `npm run nightshift -- preflight` from the submission repository. It tests the configured target base commit in a temporary detached worktree with a minimal environment, checks GitHub permissions and remote branch alignment, counts SonarQube findings without existing local or remote-tracking branches, and checks Gemini DNS, key presence and the Tirion executable. Refresh the target's remote-tracking refs first. The target must be trusted and its test command must work in a clean checkout.

The command returns a nonzero exit code on blockers, including no eligible work. If existing branches cover every finding, it lists matching open PRs and checks their current SonarCloud results without changing branches or PRs. A missing match or pending result requires review. It does not create a shift or PR, validate Gemini billing, or prove that GitHub checks will arrive. Follow a successful preflight with a short live shift capped at one PR. Verify the SonarCloud check on that commit before the six-hour run. If every scan fails, the report marks backlog and gate status unknown.

### Run an Overnight Shift (Default: 6 Hours)
```bash
npm run nightshift -- run \
  --target-repo /path/to/target-repo \
  --project-key your-sonar-project-key \
  --duration-minutes 360 \
  --poll-seconds 300
```

### Pull-the-plug recovery demo

Use interactive Bash on Linux or WSL with job control enabled. Refresh the target refs and run `npm run nightshift -- preflight` first. Proceed only with a trusted target and an eligible finding. Idle review cannot exercise solver recovery. Start recording before running this command.

```bash
shift_id="recovery-$(date -u +%Y%m%dT%H%M%SZ)"
node --import tsx src/cli.ts run --shift-id "$shift_id" --max-cycles 1 --max-prs 1 --pause-before-verify --dry-run --no-pr
```

The first successful Tirion exit triggers a one-time SIGSTOP at the entrance to verification, after Omega checkpoints the solver. If no issue reaches this point, the process can exit without pausing. A successful exit alone does not establish patch quality. All normal checks still apply.

When Bash reports a stopped job, run `jobs -l`. Match the stopped Node command and PID to the pause message. **Only for that stopped runner**, use `kill -KILL PID` with the printed numeric PID. To continue without a crash instead, use `fg` on that job. Ctrl+C requests a graceful drain while running.

After confirming the runner was killed, keep the same shell, worktree, local SQLite file and shift ledger. Resume without polling for another issue.

```bash
node --import tsx src/cli.ts resume "$shift_id" --max-cycles 0 --max-prs 1 --dry-run --no-pr
grep -E 'tirion_solver|verification_pause|crash_recovery|verify_gate|shift_end' "runs/$shift_id/run.log"
npm run nightshift -- status "$shift_id"
```

Compare the paused and resumed thread IDs. Check that verification ran before any further solver launch. A rejected patch may legitimately trigger a new attempt. For an authorized live PR, omit both `--dry-run --no-pr` flags from **both** commands before starting and check the publication settings. The local rehearsal still uses real services and can leave a remediation branch. Use a separate eligible finding for any subsequent run.

### Useful Commands
| Command | Purpose |
|---|---|
| `npm run doctor` | Checks Node, Git, `gh`, `tirion`, `tirion vortex status`, env vars, and SonarQube Cloud |
| `npm run diagram` | Exports the live Omega `workflowToMermaid` diagram |
| `npm run test:coverage` | Runs unit, integration, retry-loop, escalation, cron, memory, and pull-the-plug recovery tests with lcov |
| `npm run nightshift -- schedule --cron "0 2 * * *"` | Runs automated nightly shifts on a recurring UTC cron schedule (Omega Recipe 41) |
| `npm run nightshift -- status <shiftId>` | Prints safe non-sensitive durable shift summary |
| `npm run nightshift -- report <shiftId>` | Regenerates `runs/<shiftId>/MORNING_REPORT.md` |

---

## Artifacts Produced Per Shift (`runs/<shiftId>/`)
- `run.jsonl` — Structured timestamped JSONL audit log for every cycle, tool, agent, and recovery event
- `run.log` — Human-readable timestamped execution log
- `state.json` — Atomic durable shift ledger
- `MORNING_REPORT.md` & `morning-report.json` — Handover report with SonarQube Before/After metrics, verified PRs, honest escalations, crash-recovery audit trail, and 2-minute engineer review checklist
- `tirion-artifacts/` — Raw Tirion headless JSONL streams and `--result-file` summaries

---

## License
MIT — see [LICENSE](./LICENSE).
