# SonarShift (`nightshift-crew`)

**Overnight Autonomous SonarQube & Security Remediation Crew** built for the **WeMakeDevs Night Shift Hackathon** using **Future AGI Omega** (`@future-agi/omega-core`, `@future-agi/omega-memory`) and **Sonar Tirion** + **SonarQube Cloud**.

[![Quality Gate Status](https://sonarcloud.io/api/project_badges/measure?project=ArnavMohan65_nightshift-crew&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=ArnavMohan65_nightshift-crew)
[![Coverage](https://sonarcloud.io/api/project_badges/measure?project=ArnavMohan65_nightshift-crew&metric=coverage)](https://sonarcloud.io/summary/new_code?id=ArnavMohan65_nightshift-crew)
[![Bugs](https://sonarcloud.io/api/project_badges/measure?project=ArnavMohan65_nightshift-crew&metric=bugs)](https://sonarcloud.io/summary/new_code?id=ArnavMohan65_nightshift-crew)
[![Vulnerabilities](https://sonarcloud.io/api/project_badges/measure?project=ArnavMohan65_nightshift-crew&metric=vulnerabilities)](https://sonarcloud.io/summary/new_code?id=ArnavMohan65_nightshift-crew)
[![Code Smells](https://sonarcloud.io/api/project_badges/measure?project=ArnavMohan65_nightshift-crew&metric=code_smells)](https://sonarcloud.io/summary/new_code?id=ArnavMohan65_nightshift-crew)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

SonarShift polls SonarQube Cloud, ranks findings, and dispatches **Sonar Tirion CLI** headlessly inside isolated Git worktrees. **Omega** coordinates triage, verification, bounded retries, SQLite crash recovery, and escalation. It **never pushes to `main` and never auto-merges**—every shift produces pull requests for human review, a [Morning Handover Report](./runs/shift-nightshift-6h/MORNING_REPORT.md), and a local replay dashboard.

---

## At-a-Glance Proof

| Category | Verified Result | Direct Evidence |
|---|---|---|
| **Submission Repo Gate** | Unmodified SonarQube Cloud Quality Gate **`OK`** · **0 Bugs, 0 Vulns, 0 Hotspots, 0 Smells, 0.0% Dup, 89.5% Coverage** · 142 Vitest tests (94% local line cov) | [SonarCloud Dashboard](https://sonarcloud.io/summary/new_code?id=ArnavMohan65_nightshift-crew) · [Tirion CLI Commit `8900a9f`](https://github.com/ArnavMohan65/nightshift-crew/commit/8900a9f) |
| **Real-World Zod v4.6.7 Benchmark** | **8 of 9 (`88.9%`)** fixable `src/v4` bugs & smells confirmed **`CLOSED / FIXED`** on SonarCloud (incl. 3 CRITICAL bugs + 1 MAJOR ReDoS) · **2,104/2,104 tests passing** · 2 risky PRs honestly held | [`ArnavMohan65/zod-pilot`](https://github.com/ArnavMohan65/zod-pilot) · [Zod SonarCloud Gate `OK`](https://sonarcloud.io/summary/new_code?id=ArnavMohan65_zod-pilot) |
| **6h 27m Unattended Shift (V1)** | **`6h 27m 28s`** across 25 cycles, opening 9 PRs. One further approved fix was lost to a rejected `git push`. Includes a scripted kill and restart at 3h 12m (0 duplicate PRs) | [Live Replay Dashboard](https://arnavmohan65.github.io/nightshift-crew/) · [Morning Report](./runs/shift-nightshift-6h/MORNING_REPORT.md) · [Run Log](./runs/shift-nightshift-6h/run.log) |
| **6h Uninterrupted Shift (V2)** | **`6h 00m 01s`** in one process across 67 cycles. Every finding already had a PR, so it made no new fixes: it re-checked 10 open PRs, found 5 conflict pairs and rode out one failed refresh | [Morning Report](./runs/shift-nightshift-v2-6h/MORNING_REPORT.md) · [Run Log](./runs/shift-nightshift-v2-6h/run.log) |
| **Merge Gate, Live** | On a real Zod bug, SonarShift opened a draft PR and marked it ready 51 seconds later, once SonarQube passed that commit. A person merged it, and SonarQube confirmed the bug `CLOSED / FIXED` | [PR #9](https://github.com/ArnavMohan65/zod-pilot/pull/9) · [Run Log](./runs/zod-merge-gate-live/run.log) |
| **Pull-the-Plug Crash Recovery** | Synchronous Omega `SqliteWorkflowRunStore` checkpointing (`durability: "sync"`) survives live `SIGKILL` without repeating completed Tirion work | [Live recovery log](./runs/recovery-20261219T112335Z/run.log) · [SIGKILL Integration Tests](./tests/workflow-and-crash-recovery.test.ts) |

---

## Architecture & Data Flow

### End-to-End System Data Flow

```mermaid
flowchart LR
  CLI["CLI / Cron Scheduler (src/cli.ts)"] --> Runner["NightShift Runner (src/runner/night-shift.ts)"]
  Sonar["SonarQube Cloud API (issues, hotspots, PR gates)"] <--> Runner
  Runner <--> SQLite["Omega SQLite Checkpointer + Atomic state.json"]
  Runner <--> Mem["Omega FileMemoryStore (Cross-Shift Lessons)"]
  Runner --> Graph["Omega Multi-Agent Graph (triage -> verify -> report)"]
  Graph --> Worktree["Isolated Git Worktree (nightshift/sonar-*)"]
  Worktree <--> Tirion["Sonar Tirion CLI (Headless Fix + secrets scan)"]
  Worktree --> Tests["Secret-Stripped Test Runner (buildMinimalTestEnv)"]
  Graph -->|"Verified PR only"| GitHub["GitHub Pull Requests (Never pushes to main)"]
  GitHub -.->|"PR Check Gate"| Sonar
  Runner --> Outputs["MORNING_REPORT.md + Live Replay Dashboard"]
```

### Per-Issue Omega + Tirion Closed-Loop Workflow

```mermaid
flowchart TD
  n_input(["Issue Input"])
  n_triage_planner["Triage & Remediation Planner (Omega Agent)"]
  n_prepare_branch[["Prepare Isolated Worktree (never touches main)"]]
  n_tirion_solver[["Tirion Headless Worker (Recipe 52 + Sonar MCP/Vortex)"]]
  n_verify_gate[["Isolated Tests + tirion secrets + Blast-Radius Gate"]]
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
1. **Omega Multi-Agent Workflow (`src/workflow/remediation-workflow.ts`):** Uses `defineWorkflow`, `agentStep`, `toolStep`, `workflowEdge`, and native `workflowLoopEdge` (combining Omega Recipes **39, 41, 45, 46, and 52**), plus cross-shift `FileMemoryStore` lesson recall (`src/persistence/remediation-memory.ts`).
2. **Tirion as a Supervised Headless Worker (`src/integrations/tirion-worker.ts`):** Omega spawns `tirion --prompt ... --mode build --format jsonl --result-file ... --timeout ...` inside an isolated git worktree with SonarQube Cloud / Vortex environment variables passed strictly in memory.
3. **Closed-Loop Quality & Security Verification:** Every candidate patch runs:
   - Target repository test suite in a **secret-stripped minimal environment** (`buildMinimalTestEnv` with isolated temp `HOME`)
   - **`tirion secrets scan .`** local secret scan
   - Deterministic **blast-radius guardrails** (protected `main` branch ban, max files per PR, max diff lines, forbidden paths like `.env` and `.github/workflows/`, reviewed-tree identity binding)
   - **Omega Security Verifier Agent** guarded by Omega's built-in `secretsCheck()` on every agent stage
   - **Live SonarQube Cloud PR Check** + bounded cloud-feedback self-repair on the same PR
4. **Pull-the-Plug Crash Recovery (`SqliteWorkflowRunStore` + `ShiftStore`):**
   - Omega persists every superstep synchronously to SQLite via `createWorkflowCheckpointer({ store, durability: "sync" })`.
   - Run `npm run nightshift -- resume <shiftId>` to skip completed issues and resume an active thread from its last saved checkpoint. Keep both the shift ledger and local SQLite database.

---

## Independent Open-Source Benchmark — Real Zod v4.6.7

To prove SonarShift works on real production code beyond a demo app, we evaluated it against an unmodified snapshot of upstream **[Zod v4.6.7](https://github.com/colinhacks/zod)** (336 files, 5,200-line `schemas.ts`, 2,100+ Vitest runtime tests) mirrored at [`ArnavMohan65/zod-pilot`](https://github.com/ArnavMohan65/zod-pilot) and scanned by [`ArnavMohan65_zod-pilot`](https://sonarcloud.io/summary/new_code?id=ArnavMohan65_zod-pilot) on SonarQube Cloud (**zero planted bugs**).

- **Confirmed Results on `main` (`835dd2e`):** **8 of 9 (`88.9%`)** fixable `src/v4` bugs & smells **confirmed `CLOSED / FIXED`** on SonarQube Cloud reanalysis; Quality Gate **`OK` (PASSED)**; Bugs **`9 → 4`**, Code Smells **`200 → 197`**; **`2,104 / 2,104` Vitest tests passing** across 134 suites (+4 new regression tests added by Tirion).
- **Controls Used:** Scoped `--issue-keys` allowlist, secret-stripped `buildMinimalTestEnv`, cross-shift Omega `FileMemoryStore` lesson recall, and `review-prs --test` disposable-mirror merge simulation.

| PR | Issue Key | Rule & Severity | File | Diff | Outcome |
|---|---|---|---|---|---|
| [#1](https://github.com/ArnavMohan65/zod-pilot/pull/1) | `AaKOYPClJ7EgO8WEgFJt` + `...FJ1` | `S7737` MINOR Smell (×2) | `src/v4/core/json-schema-generator.ts`, `to-json-schema.ts` | `+23/-2` | **Merged · Confirmed `CLOSED / FIXED`** |
| [#3](https://github.com/ArnavMohan65/zod-pilot/pull/3) | `AaKOYPBvJ7EgO8WEgFJj` | `S2871` **CRITICAL BUG** | `src/v4/classic/from-json-schema.ts` | `+8/-1` | **Merged · Confirmed `CLOSED / FIXED`**, but introduced a regression (see below) |
| [#4](https://github.com/ArnavMohan65/zod-pilot/pull/4) | `AaKOYPB8J7EgO8WEgFJk` | `S3923` **MAJOR BUG** | `src/v4/locales/he.ts` | `+10/-1` | **Merged · Confirmed `CLOSED / FIXED`** |
| [#5](https://github.com/ArnavMohan65/zod-pilot/pull/5) | `AaKOYPDMJ7EgO8WEgFJ0` | `S8786` **MAJOR ReDoS** | `src/v4/core/util.ts` | `+14/-1` | **Merged · Confirmed `CLOSED / FIXED`** |
| [#6](https://github.com/ArnavMohan65/zod-pilot/pull/6) | `AaKOYPDCJ7EgO8WEgFJw` + `...FJx` | `S4335` **CRITICAL BUG** (×2) | `src/v4/core/schemas.ts` | `+10/-2` | **Merged · Confirmed `CLOSED / FIXED`** |
| [#8](https://github.com/ArnavMohan65/zod-pilot/pull/8) | `AaKOYPDCJ7EgO8WEgFJv` | `S9383` **MAJOR BUG** | `src/v4/core/schemas.ts` | `+18/-1` | **Merged · Confirmed `CLOSED / FIXED`** |
| [#7](https://github.com/ArnavMohan65/zod-pilot/pull/7) | `AaKOYPDCJ7EgO8WEgFJu` | `S6544` MAJOR BUG | `src/v4/core/schemas.ts` | `+39/-2` | **Held (`review-prs`: Hold)** — SonarCloud PR Gate caught `ERROR` (`S6544`) in an extra branch |
| [#2](https://github.com/ArnavMohan65/zod-pilot/pull/2) | `AaKOYPDgJ7EgO8WEgFJ2` | `S1523` CRITICAL VULN | `src/v4/core/compile.ts` | `+19/-1` | **Held (Human Review)** — Added JIT hardening, but `new Function` is intentional in Zod's JIT compiler |

- **What these findings were:** Severities are SonarQube's labels. Most fixes removed redundant code or tightened types (`S3923`, `S4335`, `S9383`, `S7737`) and did not change behavior users would notice.
- **A regression we caught afterwards:** PR #3 satisfied `S2871` with `localeCompare`, which treats distinct keys such as `"\u00e9"` and `"e\u0301"` as equal. `uniqueItems` then accepted some duplicates it used to reject. All tests and the Quality Gate passed. A later review found it, and Tirion (`sess_769f140bfcbea177`) replaced it with a code-unit comparison plus a regression test (2,105 tests passing).
- **Benchmark Disclosures:** One pre-benchmark fixture commit (`4124002`) replaced a third-party URL userinfo fixture in `src/v4/classic/tests/string.test.ts:406` with `example.com` so the unmodified `tirion secrets scan .` scanner could run cleanly; 3 of 137 classic test suites (`redos`, `file`, `to-json-schema`) were omitted due to optional dev dependencies not bundled in the npm package snapshot.

---

## Verified 6-Hour Overnight Shift Results

SonarShift completed an unattended **`6h 27m 28s`** overnight shift (**`shift-nightshift-6h`**, `2026-12-18T07:42:53Z` → `2026-12-18T14:10:22Z`) against [`ArnavMohan65/nightshift-demo-target`](https://github.com/ArnavMohan65/nightshift-demo-target):

- **Main Repo SonarQube Cloud Quality Gate:** [`PASSED (OK)`](https://sonarcloud.io/summary/new_code?id=ArnavMohan65_nightshift-crew) — **0 Bugs, 0 Vulnerabilities, 0 Security Hotspots, 0 Code Smells, 0.0% Duplication, 89.5% Coverage** (unmodified Sonar way Quality Gate; 142 Vitest tests, 94% local line coverage, including [Tirion CLI-authored tests](./tests/tirion-cli-worker.test.ts) from session `sess_d030012ea7456b10`)
- **Morning Handover Report:** [`runs/shift-nightshift-6h/MORNING_REPORT.md`](./runs/shift-nightshift-6h/MORNING_REPORT.md)
- **Full 6-Hour Timestamped Logs:** [`runs/shift-nightshift-6h/run.log`](./runs/shift-nightshift-6h/run.log) | [`runs/shift-nightshift-6h/run.jsonl`](./runs/shift-nightshift-6h/run.jsonl)
- **Pull Requests Opened Autonomously:** **9 PRs that passed local checks** opened during the 6-hour shift ([PR #2](https://github.com/ArnavMohan65/nightshift-demo-target/pull/2) – [PR #10](https://github.com/ArnavMohan65/nightshift-demo-target/pull/10), plus [PR #1](https://github.com/ArnavMohan65/nightshift-demo-target/pull/1) from the initial smoke test), proposing fixes for CRITICAL/MAJOR vulnerabilities (`S5542`, `S4790`, `S2245`, `S5332`), bugs (`S3923`, `S1764`), and code smells (`S6679`), each with regression tests + `tirion secrets scan .` + blast-radius checks.
- **Target outcome:** The target branch ended at `ERROR` with 3 bugs and 6 vulnerabilities. Open PRs are proposals and do not change the target branch metrics. After human review on Dec 22 we merged #3, #7 and #10, closed #5 (invented fee) and #6 (superseded by #7), and kept #1, #2, #4, #8 and #9 on hold.
- **The V1 "escalation" was a failed push:** The verifier approved a fix for `S4790` in `src/crypto.js` on attempt 2, then `git push` was rejected because PR #1 already used that branch. The runner hid the error, so the archived report wrongly says one attempt and "branch discarded cleanly". The archived files are unchanged. Tirion has since fixed the reporting (`src/workflow/workflow-failure.ts`), so a failed step is now logged and reported with its real cause.
- **A wrong fix the checks missed:** [PR #5](https://github.com/ArnavMohan65/nightshift-demo-target/pull/5) cleared an identical-branches warning by changing the enterprise fee from 2.9% to an invented 1.5%, with a test asserting the new number. Tests, the verifier and SonarQube all passed it. We closed it unmerged, then built the [merge gate](#merge-gate) below, which holds this kind of change.
- **Live recovery evidence:** In a separate run we killed the process with `SIGKILL` after Tirion finished and before verification. A new process resumed the same Omega thread and went straight to verification, with 1 Tirion call in total ([log](./runs/recovery-20261219T112335Z/run.log)).
- **V1 restart evidence:** The [shift ledger](./runs/shift-nightshift-6h/state.json) records nine completed issues preserved at `10:55:21Z` and no active thread at restart. A separate [integration test](./tests/workflow-and-crash-recovery.test.ts) interrupts a workflow after the simulated Tirion step and checks that resume skips that step using real Omega SQLite checkpoints.
- **Live Self-Healing & Cross-Shift Memory:** Exercised Omega’s `workflowLoopEdge` retry loop (PR #6 passed on attempt 2 after Verifier feedback) and `FileMemoryStore` cross-shift lesson recall across 7 cycles.
- **What was staged in V1:** `nightshift-demo-target` is a sample app we wrote with deliberate SonarQube findings. During the shift, a script pushed two simulated developer commits containing planted findings (`10:09Z`: `S4790` and `S5332`; `12:15Z`: `S3923`). The same script killed the runner at `10:54:58Z`, while it was sleeping between cycles, and restarted it about 20 seconds later. Nobody touched the crew during the run. The fixes, PRs and logs are real. For findings we did not plant, see the Zod benchmark.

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

### Run an Overnight Shift (Default: 6 Hours)
```bash
npm run nightshift -- preflight
npm run nightshift -- run \
  --target-repo /path/to/target-repo \
  --project-key your-sonar-project-key \
  --duration-minutes 360 \
  --poll-seconds 300
```

### Inspect a Shift (Live Replay Dashboard)
- **Hosted 6h 27m Replay (No Install Needed):** [`https://arnavmohan65.github.io/nightshift-crew/`](https://arnavmohan65.github.io/nightshift-crew/)
- **Generate Locally or Watch Live:**
```bash
npm run nightshift -- dashboard shift-nightshift-6h
# For an active shift, watch live in a second terminal:
npm run nightshift -- dashboard shift-demo-01 --watch
```

Open the printed HTML file locally. The dashboard lives under the state directory, outside the audit logs. Replay advances through recorded events, while totals and the review queue show the latest snapshot. Watch mode refreshes the export every three seconds until the shift stops. The file includes project identifiers, file names and PR links, and omits raw prompts, process output and log messages.

### Useful Commands
| Command | Purpose |
|---|---|
| `npm run doctor` | Checks Node, Git, `gh`, `tirion`, `tirion vortex status`, env vars, and SonarQube Cloud |
| `npm run nightshift -- plug-test` | Kills the real crew mid-job on a throwaway copy, resumes it and prints pass or fail (Linux/WSL) |
| `npm run nightshift -- preflight` | Checks baseline tests (minimal env), GitHub access, eligible backlog, Gemini DNS, and Tirion |
| `npm run nightshift -- run --issue-keys K1,K2` | Scopes remediation strictly to an explicit SonarQube issue key allowlist |
| `npm run nightshift -- review-prs --test` | Simulates merges against base in a disposable mirror, runs tests, and flags pairwise conflicts |
| `npm run nightshift -- dashboard <shiftId>` | Exports interactive local HTML replay/watch dashboard |
| `npm run nightshift -- schedule --cron "0 2 * * *"` | Runs automated nightly shifts on a recurring UTC cron schedule (Omega Recipe 41) |
| `npm run nightshift -- status <shiftId>` | Prints safe non-sensitive durable shift summary |
| `npm run nightshift -- report <shiftId>` | Regenerates `runs/<shiftId>/MORNING_REPORT.md` |
| `npm run diagram` | Exports the live Omega `workflowToMermaid` diagram |
| `npm run test:coverage` | Runs all 142 unit, integration, retry-loop, escalation, cron, memory, and `SIGKILL` recovery tests |

---

## How We Built It & AI Tools Used

- **Sonar Tirion** is the only agent that writes fixes at runtime, for every PR above. We also build this repository with it. Each session ID below is a recorded Tirion CLI run:

  | What Tirion built here | Session |
  |---|---|
  | Tests for the headless Tirion worker | `sess_d030012ea7456b10` |
  | Honest failure reporting, then its refactor | `sess_03f5efe299fc1da1`, `sess_381e370275f55ce7` |
  | The merge gate | `sess_7764a061fe4a94a7` |
  | The Zod regression fix, in `zod-pilot` | `sess_769f140bfcbea177` |
  | Live check for existing branches | `sess_b8869540b6bed70f`, `sess_33a8570aec531301` |
  | Support for SonarQube's renamed GitHub check | `sess_7e7bc425ac45606d` |
  | The Morning Report's short version | `sess_960d13dccf41f3f3`, `sess_bdee5c4c9edbee65`, `sess_f548d6311b981cc8` |
  | The one-command kill test | `sess_53d954629746b07f`, `sess_e6f3e5daeaac4100`, `sess_ee8a5d6d8077fc43` |
  | Learning from merged and rejected PRs | `sess_5b17031f5c8f06b1`, `sess_38a3832c0225872a`, `sess_b3d57ad52b1287be`, `sess_1b27f226393d070f` |

- **Other AI tools:** Codex, Claude Code and Gemini/Antigravity were also used for code, tests, review and documentation, including the first version of the crew.
- **Runtime model:** Gemini 3.5 Flash powers the Omega agents and Tirion.

---

## Safety, Verification & Operational Controls

**What verification means here** — Local checks cover tests (executed in a secret-stripped minimal environment with temporary `HOME`), secret scanning, and patch scope. SonarShift stages new files before scanning and gives the verifier a screened patch of up to 16,000 characters. The configured model receives this source code and Omega checkpoints may retain it locally. The verifier must explicitly approve. Changes to the staged Git tree invalidate approval, and only the reviewed commit is pushed. Vortex readiness is diagnostic. SonarShift checks the SonarCloud GitHub App result on each PR it opens during the shift. It never merges. A passing PR check covers new code and does not prove that a pre-existing finding was resolved. Review the original finding before merging, and require the SonarQube check in your repository rules, as both of our target repositories do.

### Merge gate
SonarShift opens every PR as a **draft**, which GitHub refuses to merge, and never merges anything itself.
- **Ready:** the PR leaves draft only when SonarQube passes on that exact commit and no risky change is flagged. If a later check no longer passes, it goes back to draft.
- **Hold:** changes to prices or fees, encryption, digests, endpoints or TLS verification keep the PR in draft. SonarShift comments with the reasons and lists it under "Held for a human decision" in the Morning Report. Only a person can release a hold.
- **Evidence:** replaying the rules on the 10 PRs from the demo target held six (#1, #2, #4, #5, #8, #9) and cleared four (#3, #6, #7, #10), matching our human review. The gate was added on Dec 22, after the V1 and V2 runs.
- **Live proof:** in a 6-minute supervised run limited to one unplanted Zod finding (`S2201`), [PR #9](https://github.com/ArnavMohan65/zod-pilot/pull/9) opened as a draft at `13:11:26Z`. SonarQube passed it, and the gate marked it ready at `13:12:17Z` ([log](./runs/zod-merge-gate-live/run.log)). After human review it was merged, and SonarQube closed the finding (Zod bugs now 3). The hold path has been replayed and tested, but not yet triggered on a live PR.
- **Enforced by GitHub:** since Dec 22, `main` in `zod-pilot`, `nightshift-demo-target` and this repository requires the `SonarCloud Code Analysis` check, for admins too. [Zod PR #7](https://github.com/ArnavMohan65/zod-pilot/pull/7), which fails that check, is blocked from merging. The rule was not in place for earlier merges.
- **Limits:** the rules are text heuristics (`src/guardrails/risk.ts`). They can miss a risky change or hold a safe one.

### Learning from people
At the start of a shift that can open PRs, SonarShift reads which of its earlier PRs people merged or closed and stores each decision in Omega's memory. A rejection is recalled first and replaces the automatic "checks passed" lesson for the same rule and file. Only comments by an owner, member or collaborator are used, because the repository is public and the text reaches the agents. Checked against the real closed PRs of the demo target: the lesson for PR #5 changed from a success to "changed the enterprise platform fee from 2.9% to 1.5%". **Live proof:** in a one-cycle supervised run on Dec 22 the crew learned 3 merges and 2 rejections from GitHub ([log](./runs/decisions-live-20261222/run.log)). It opened no PRs: its only backlog scan failed, and every open finding there already has a branch. A planner using such a lesson on new work is covered by an automated test, not yet by a live run.

### Cloud checks and retry policy
- Each successful poll and the final check inspect this shift's PRs with `gh api`. The GitHub account needs read access to pull requests and checks. The integration checks the SonarQube Cloud app (`sonarcloud` or `sonarqubecloud`) and a SonarCloud EU details URL with matching project and PR parameters. When GitHub returns no matching check, SonarShift queries `/api/project_pull_requests/list` once per poll. A definitive gate must match the PR number, URL, base, head branch and full commit SHA. GitHub must still report that same open PR head after verification. Only an active matching check is pending. Missing, stale or ambiguous evidence remains unverified.
- A failed check can trigger another Omega thread on the same branch if the issue is still open, the local SHA matches the reviewed PR head and attempts remain. The planner receives previous lessons and Tirion receives up to 20 open PR findings. The retry uses the original per-issue budget. A failure at the end of the shift requires human review.
- Fresh work skips existing local or remote-tracking remediation branches and issues targeting files already touched in the shift. Before picking new work it lists the live branches on GitHub, and picks nothing that cycle if it cannot. Deferred findings remain open. API outages back off up to five minutes. Hotspot outages are reported separately.
- Use a fresh ID for every new run. Resume retains the original deadline and requires matching model, target, base branch, dry-run and PR settings. An in-flight issue can finish after the deadline. The archived six-hour run is read-only. To exercise hard interruption locally, run `npm test -- tests/workflow-and-crash-recovery.test.ts -t SIGKILL`.

### Review existing remediation PRs & quiet cycles
When all findings already have branches, refresh the target repository with `git fetch origin` and check that its local base branch is current:

```sh
npm run --silent nightshift -- review-prs
npm run --silent nightshift -- review-prs --local --test
npm run nightshift -- preflight --review-idle --test
npm run nightshift -- run --review-idle --test --max-cycles 2 --poll-seconds 15 --dry-run --no-pr
```

Both `review-prs` modes simulate merges against the local base commit in a disposable Git mirror without modifying your checkout. Only use `--test` for trusted code; a worktree provides filesystem separation, not a security sandbox. Review flags highlight potential changes to pricing, encryption, digests, and TLS for human inspection. In `--review-idle` mode, new findings and retries retain priority, while unchanged base/head/test revisions reuse cached merge results across cycles.

### Pull-the-plug recovery demo
**One command** (Linux or WSL, needs a working setup and an eligible finding in the target):

```bash
npm run nightshift -- plug-test
```

It copies the target without a remote, starts the real crew, kills it with `SIGKILL` once Tirion has finished a fix, resumes in a new process, and checks that the same job continued without repeating finished work. Run twice for real on Dec 22 against `nightshift-demo-target`: all five checks passed both times.

**By hand:** Use interactive Bash on Linux or WSL with job control enabled. Refresh target refs and run `npm run nightshift -- preflight` first:

```bash
shift_id="recovery-$(date -u +%Y%m%dT%H%M%SZ)"
node --import tsx src/cli.ts run --shift-id "$shift_id" --max-cycles 1 --max-prs 1 --pause-before-verify --dry-run --no-pr
```

The first successful Tirion exit triggers a one-time `SIGSTOP` at the entrance to verification, after Omega checkpoints the solver. Run `jobs -l`, verify the printed runner PID, and run `kill -KILL <PID>` on that stopped runner. Then resume in the same shell without polling for another issue:

```bash
node --import tsx src/cli.ts resume "$shift_id" --max-cycles 0 --max-prs 1 --dry-run --no-pr
grep -E 'tirion_solver|verification_pause|crash_recovery|verify_gate|shift_end' "runs/$shift_id/run.log"
npm run nightshift -- status "$shift_id"
```

Compare the paused and resumed thread IDs and confirm verification ran without repeating the completed solver.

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
