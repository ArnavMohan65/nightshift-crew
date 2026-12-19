# SonarShift (`nightshift-crew`) — All-in-One Agent Guide, Rules & Live State

Single all-in-one source of truth for all coding agents (**Codex, Claude Code, Gemini/Antigravity, Tirion**) working on **SonarShift**, our MIT-licensed entry for the [WeMakeDevs Night Shift Hackathon](https://www.wemakedevs.org/hackathons/nightshift) (Dec 17–23, 2026 IST, sponsored by Sonar and Future AGI).

`GEMINI.md` and `CLAUDE.md` point directly here. `docs/HANDOFF.md` has been retired and consolidated into this file.

> **Before starting work:** Read this entire file and [README.md](./README.md), then reconcile against live Git state (`git status -sb`, `git branch -avv`, `git log --oneline -15`). Never print secret values. **Update this file whenever architecture, verification baselines, branch/run state, or roadmap status change.**

---

## 1. Mission & 100-Point Judging Rubric
Build **SonarShift**: an autonomous overnight **SonarQube & Security Remediation Crew** using **Future AGI Omega** (`@future-agi/omega-core`, `@future-agi/omega-memory`) supervising **Sonar Tirion** in headless mode inside isolated git worktrees.

- **25 pts — Tirion & SonarQube Use (Sonar):** Tirion genuinely used to build/improve the repo AND invoked at runtime; SonarQube issues visibly found and fixed; `main` passes the **unmodified** SonarQube Quality Gate on substantive code.
- **25 pts — Omega Framework Use (Future AGI):** Clear multi-agent roles & handoffs, durable `SqliteWorkflowRunStore` checkpointing (`durability: "sync"`) with zero duplicate work after crash recovery, and genuine 6+ hour unattended run logs in `runs/`.
- **20 pts — How Well Both Tools Work Together *(Official Tie-Breaker)*:** Aim for **Best** tier — Omega supervises Tirion CLI headlessly (Recipe 52) and verifies patches against SonarQube Cloud API / MCP + tests + `tirion secrets scan .` in a closed `workflowLoopEdge` retry loop.
- **20 pts — Would a Real Team Leave This Running? (WeMakeDevs):** Isolated worktrees, minimal isolated test env, zero pushes to `main`, blast-radius limits, merge-conflict review, honest escalations.
- **10 pts — Demo Video (≤ 3 minutes):** Shows Tirion + SonarQube, Omega agents, live pull-the-plug crash & resume, and the Morning Report.
- **Bonus Awards:** AirPods 5 (Best Morning Report), Keychron Keyboard (Best Social Post), Apple HomeView Draw (social post + star `future-agi/omega` — **starred**).

---

## 2. Hard Non-Negotiable Rules & Safety Guardrails
1. **Test-Before-Commit & Docs Discipline:** Every feature, enhancement, or fix MUST include focused automated tests and pass all Standard Verification Commands (Section 10) before committing. Update `AGENTS.md` whenever meaningful project state, capabilities, or roadmap items change.
2. **Immutable Run Evidence:** Treat `runs/shift-nightshift-6h/` as immutable—never edit, delete, regenerate, or fabricate any part of it. Preserve newer runs and raw evidence; always use fresh shift IDs for new runs. Never blindly stage untracked `runs/` directories; keep auth outputs, raw Tirion artifacts, SQLite checkpoints, memory stores, caches, and `.env` out of Git.
3. **Unmodified SonarQube Quality Gate:** Never weaken, alter, or bypass the Sonar way Quality Gate, never add `NOSONAR`, and never manipulate exclusions, coverage, or duplication metrics. Keep Vitest line coverage **≥ 85%** across all of `src/` (including `src/cli.ts`).
4. **Zero Secrets:** Never commit secrets, API keys, or `.env` files. Never request tokens in chat. Run `/home/mohit/.local/bin/tirion secrets scan .` before committing.
5. **Package Scope Rule:** Use ONLY official `@future-agi/omega-*` npm packages—**never** install anything from `@omega/*`. Keep `package.json` and `package-lock.json` strictly synchronized so `npm ci --ignore-scripts` passes in CI.
6. **Engineering Standards:** Strict TypeScript (`strict: true`), ESM (`NodeNext`), Node.js `>= 22.18.0`. Prefer small functions, explicit failures, low cognitive complexity, minimal dependencies, and focused tests. Avoid unsafe logging (`tssecurity:S8689`), regex backtracking (`typescript:S8786`), and unpinned GitHub Actions (`githubactions:S7637`).
7. **Remediation Safety:** Always work in isolated `nightshift/sonar-*` git worktrees with minimal test env (`buildMinimalTestEnv`, temporary `HOME`, no inherited API keys/tokens). Protect `main`, forbidden paths, retry budgets, and PR caps. Never auto-merge, delete branches to manufacture eligible work, or introduce deliberate bugs for a demo. Remember a worktree is not a security sandbox—only execute trusted code and never connect production credentials.
8. **Authorization Boundary:** Treat roadmaps in this file as context, not authorization. Get explicit user approval before external pushes, branch merges to `main`, PR merges, live overnight shifts, or external communications unless already granted. Report uncertainty and failed checks honestly.

---

## 3. Environment & SonarQube Cloud Free Plan Constraints
- **Host:** Helios (Linux/WSL2, user `mohit`, workspace `/home/mohit/projects/`). Use `tmux` on Helios for authorized long runs.
- **Observed Versions:** Node `22.23.5` (min `22.18`), Vitest & coverage-v8 `5.1.2`, `@future-agi/omega-core` & `@future-agi/omega-memory` `1.4.2`, Sonar Tirion `0.5.0.983` at `/home/mohit/.local/bin/tirion`. Git, `gh`, `pnpm`, and Docker CLI installed.
- **LLM & Tirion:** Active model is **`gemini:gemini-3.5-flash`** (`gemini-2.5-flash` is retired for this project). Tirion CLI uses Google provider + SonarQube Docker MCP (`sonarsource/sonarqube-mcp`). **Do NOT pass `--ephemeral`** to Tirion on Linux due to `/tmp` ownership checks.
- **SonarQube Cloud Free Plan (`arnavmohan65` org):**
  - `nightshift-crew` (`ArnavMohan65_nightshift-crew`): **Automatic Analysis OFF** — CI via `.github/workflows/sonar.yml` uploads `coverage/lcov.info`.
  - `nightshift-demo-target` (`ArnavMohan65_nightshift-demo-target`): **Automatic Analysis ON** — scans `main` and PRs automatically.
  - `sonarshift-zod-pilot/target` (`ArnavMohan65_zod-pilot`): **Automatic Analysis ON** (confirmed live `sonar.autoscan.enabled="true"` on Dec 19, 2026) — do NOT run `tools/scan-baseline.sh --upload` while Automatic Analysis is enabled.
  - **Vortex:** Unavailable on this free organization (`phase: unavailable`)—report accurately and rely on SonarQube Cloud Web API, SonarQube MCP Server, tests, and `tirion secrets scan .`.
- **Workspace Preservation:** Preserve sibling worktrees `nightshift-reconciliation`, `nightshift-target-line-count`, and `sonarshift-zod-pilot/state/fixture.0ZA8ul`. Never commit or publish `/home/mohit/projects/sonarshift-zod-pilot` parent (only use its `target/` or `state/` worktree git repos). Ignore unrelated `influences` and `grocery-bot`.

| Local path under `/home/mohit/projects/` | GitHub | SonarCloud key & analysis |
|---|---|---|
| `nightshift-crew` | [ArnavMohan65/nightshift-crew](https://github.com/ArnavMohan65/nightshift-crew) | `ArnavMohan65_nightshift-crew` · CI with LCOV, Automatic Analysis OFF |
| `nightshift-demo-target` | [ArnavMohan65/nightshift-demo-target](https://github.com/ArnavMohan65/nightshift-demo-target) | `ArnavMohan65_nightshift-demo-target` · Automatic Analysis ON |
| `sonarshift-zod-pilot/target` | [ArnavMohan65/zod-pilot](https://github.com/ArnavMohan65/zod-pilot) | `ArnavMohan65_zod-pilot` · Automatic Analysis ON |

---

## 4. Implementation Map (`src/`)
- `src/types.ts`, `src/config.ts` — Zod schemas, shift state, ports, environment & CLI overrides (including typed `issueKeys` allowlist via `--issue-keys` / `NIGHTSHIFT_ISSUE_KEYS`).
- `src/agents/crew-agents.ts` — Omega agents (`triage-planner`, `security-verifier`, `morning-reporter`) guarded by Omega `secretsCheck()` on `input`, `output`, `tool_call`, and `tool_result`.
- `src/workflow/remediation-workflow.ts` — Omega `defineWorkflow` graph (`input → triage_planner → prepare_branch → tirion_solver → verify_gate → verifier_review → evaluate_verdict → [workflowLoopEdge retry | publish_pr | escalate_issue] → output`) + `workflowToMermaid`.
- `src/integrations/tirion-worker.ts` — Supervised headless Tirion worker (Recipe 52), JSONL/result capture, timeouts, secret scanning, and Vortex diagnostics.
- `src/integrations/sonarqube.ts`, `src/integrations/pr-analysis.ts` — Paginated SonarCloud issues, hotspots, measures, quality gates, and direct PR/SHA analysis checks (distinguishing pending, stale, missing, and failed states).
- `src/integrations/git-workspace.ts`, `src/guardrails/policy.ts` — Isolated git worktrees, `buildMinimalTestEnv` (strips runner secrets/tokens and isolates temp `HOME`), reviewed-tree identity binding, idempotent PR creation, `filterAllowedIssues` allowlist, priority ranking, and blast-radius enforcement.
- `src/persistence/shift-store.ts`, `src/persistence/remediation-memory.ts` — Atomic `state.json`, timestamped `run.jsonl`/`run.log`, and cross-shift Omega `FileMemoryStore`.
- `src/runner/night-shift.ts`, `src/runner/preflight.ts`, `src/runner/review.ts` — `SqliteWorkflowRunStore` synchronous checkpointing, recovery, preflight checks, and disposable-mirror PR merge/conflict review with idle caching (all test invocations share `buildMinimalTestEnv`).
- `src/reporting/morning-report.ts`, `src/reporting/dashboard.ts`, `src/scheduler/cron.ts`, `src/cli.ts` — `MORNING_REPORT.md`/`morning-report.json`, local HTML replay/watch dashboard, UTC 5-field cron scheduler (Recipe 41), and CLI (`run`, `resume`, `schedule`, `status`, `report`, `doctor`, `diagram`, `dashboard`, `preflight`, `review-prs`).

---

## 5. Branch, Verification & Repository State (Updated Dec 19, 2026)

- **Development branch:** `refactor/streamline-shift` (branched ahead of local `main` and `origin/main` at `2fdfbc1`). Not yet merged/pushed to `main`—requires user approval before merge/push and CI SonarCloud Quality Gate re-verification on `main`.
- **Untracked local runs (preserve, DO NOT blindly stage):** `runs/shift-2026-12-18T22-18-44Z/`, `runs/shift-nightshift-v2-6h/`, and `runs/recovery-20261219T112335Z/`.
- **Historical published `main` (`2fdfbc1`):** Unmodified SonarCloud Quality Gate `OK`, 85.0% coverage, 0 bugs, 0 vulnerabilities, 0 hotspots, 0 smells, 0.0% duplication.
- **Latest `refactor/streamline-shift` verification:** Passed **59 tests in 11 files**, **93.77%+ line coverage** (CLI ~89.3%+), `typecheck`, `build`, `tirion secrets scan .`, and `git diff --check`.

### Key Development Milestones on `refactor/streamline-shift`
- `10911b0`, `623f8b9`, `40e3c7b` — Streamlined polling and persistence, enforced approval, added cloud verification, bounded retries, dashboard replay, and reviewed-tree publication.
- `bca8dc0`, `f09ec6d`, `9221437`, `70e8092` — Covered dashboard lifecycle, preflight, outages, deferred backlog, and direct PR revision checks.
- `858be82`, `59aa10b`, `402f341`, `18047bd` — Added and tested merge review, cached idle maintenance, and separate reporting.
- `21d6d89` — Added opt-in verification pause (`--pause-before-verify`) and hard-kill (`SIGKILL`) recovery tests.
- `7231480` + follow-up hardening commit — Consolidated agent docs into `AGENTS.md`, isolated `GitWorktreeManager.runTests` via shared `buildMinimalTestEnv` (stripping API keys/tokens with temp `HOME`), and added typed `--issue-keys` / `NIGHTSHIFT_ISSUE_KEYS` backlog allowlist with unit + preflight tests.

### Useful Commands
```bash
npm run nightshift -- preflight
npm run nightshift -- preflight --review-idle --test
npm run nightshift -- preflight --issue-keys KEY1,KEY2
npm run nightshift -- review-prs --test
npm run nightshift -- review-prs --local --test
npm run nightshift -- dashboard shift-nightshift-6h
npm run nightshift -- dashboard shift-nightshift-v2-6h
npm run nightshift -- status recovery-20261219T112335Z
npm test -- tests/workflow-and-crash-recovery.test.ts -t SIGKILL
```
*(Only use `--test` for trusted PRs. Local review relies on cached refs. Preflight success in idle mode may mean zero eligible fixes.)*

---

## 6. Execution Evidence & Limits

### V1 · `runs/shift-nightshift-6h/` (Committed on `main`)
December 18, 2026, 07:42:53–14:10:22 UTC (~6h 27m 28s). 25 cycles, 900s sleeps, 12 Tirion runs and 12 test runs, 9 autonomous PRs #2–#10, 1 escalation. PR #1 came from an earlier smoke test. Two disclosed simulated developer commits introduced work during the shift. The restart at 10:55:21 preserved 9 completed issues and produced no duplicates; it occurred during polling sleep with `resumedThreadId: null`. Target gate ended `ERROR` with 3 bugs and 6 vulnerabilities (open PRs did not modify `main`).

### V2 · `runs/shift-nightshift-v2-6h/` (Untracked)
December 18 at 22:21:22 through December 19 at 04:21:23 UTC (6h 00m 01s). 67 cycles, 300s sleeps, real execution with idle review and tests. All 10 open issues already had remediation branches: 0 solver calls, 0 new PRs, 0 recoveries; 10 test executions, unchanged results reused, 5 conflict pairs. 66 of 67 review cycles succeeded (1 refresh recovered next poll); 658 of 660 cloud observations passed; all 10 final checks passed. Use as evidence of maintenance and outage handling.

### Controlled Live Recovery · `runs/recovery-20261219T112335Z/` (Untracked)
On December 19, ran an isolated replay against `.nightshift/replay-K5JzCn/target` without a remote, using live SonarCloud, Gemini, Omega, and Tirion with `--dry-run --no-pr`. Preserve `.nightshift/replay-K5JzCn/state/recovery-20261219T112335Z-omega.sqlite` privately with its sidecar files.

- Thread: `recovery-20261219T112335Z-issue-AaKEAWH4FkI6YQwgFDBV`.
- Solver ran 11:24:55–11:26:11 UTC; 4 checkpoints showed solver complete and `verify_gate` next.
- POSIX-only `--pause-before-verify` stopped the runner with `SIGSTOP`; user killed the stopped process with `SIGKILL`.
- Fresh process resumed at 11:30:13 with `--max-cycles 0` (retaining target, state paths, and publication flags). Verification passed at 11:30:19; verifier escalated at 11:30:34; shift ended at 11:30:49.
- Final workflow status succeeded with 10 checkpoints, 1 solver call, 1 test run, 1 recovery, and 1 escalation. Tirion changed `hashReceiptId` in `src/crypto.js` (MD5 → SHA-256) and updated tests; despite passing tests, secrets, and scope checks, the verifier flagged a possible 32-to-64-char digest compatibility risk requiring migration review (no downstream breakage proven; no PR published).
- Proves recovery without repeating the completed solver in this scenario (interrupted side effects can still repeat). Automated `SIGKILL` tests use real child processes, Git, and SQLite with simulated external services. `Ctrl+C` requests graceful drain. Keep normal production runs free of deliberate interruptions.

---

## 7. Demo Target Review Queue (`nightshift-demo-target`)

Last observed `main`: `73ff8105ed4caeaf1cddba2fa84bbc27a374b5cf` after settlement feature #11 merged without new findings. Ten automation PRs were open—recheck all heads and base before decisions.

| PR | Head prefix | Review |
|---|---|---|
| #10 | `28e82b96` | Retry conditional simplification, candidate for review |
| #9 | `1ec01eb7` | Export HTTPS, coordinate with #8 |
| #8 | `089404b9` | Export digest compatibility |
| #7 | `7ac59d60` | `Number.isNaN` refactor |
| #6 | `8655076a` | Identical sub-expression |
| #5 | `748d2aef` | Confirm pricing semantics |
| #4 | `22b85a86` | Hold for TLS verification review |
| #3 | `44fbd9d1` | Session nonce randomness, candidate for review |
| #2 | `a0770630` | Encryption format and migration review |
| #1 | `1b97eac7` | Hold for the same receipt digest risk seen in recovery |

- **Known conflicts:** `#9/#8` in `tests/export-report.test.js`; `#7/#6` in `src/auth-token.js` and `tests/ledger.test.js`; `#7/#2`, `#6/#2`, and `#4/#2` in `tests/ledger.test.js`.
- Local disposable tests passed for `#10` alone and `#10` with `#3`. Refresh refs, inspect exact diffs and cloud checks, retest combined changes, seek human approval, and measure subsequent `main` analysis.

---

## 8. Independent Zod Pilot Workspace (`ArnavMohan65_zod-pilot`)

**ALWAYS use `/home/mohit/projects/sonarshift-zod-pilot/target` (or worktrees under `state/`) for Git operations.** The parent folder `/home/mohit/projects/sonarshift-zod-pilot` is an accidentally initialized repository with staged `node_modules`—never commit or publish that parent; preserve its tools, logs, backup, and staging area.

- MIT-licensed TypeScript snapshot from cached [Zod](https://github.com/colinhacks/zod) `4.6.7` npm archive (SHA-512 matched local registry metadata). `a9c88bd` imported source/manifest/license; `ea22baf` added benchmark docs and ignores. Verified Git bundle lives at `state/zod-pilot-ea22baf5c8560df7eb03fbdf83ee66329d98be55.bundle`.
- External harness (`tools/test.sh` + `tools/vitest.config.mjs`) uses Vitest 5.1.2, temporary `HOME`, and clean test env. Baseline & fixture checks passed **2,100 runtime tests in 134 of 137 v4 files** (3 classic suites omitted for missing optional deps: `redos`, `file`, `to-json-schema`). Keep coverage disclosures and avoid modifying tests just to make a proposed fix pass.

### Complete SonarCloud Baseline Audit (Step 1 — Completed Dec 19, 2026)
- Preserved original snapshot `state/sonar-1797685477442.json` AND added full paginated inventory `state/sonar-inventory-1797688650185.json` via extended `tools/sonar-baseline.mjs`.
- **Analysis config confirmed live:** `sonar.autoscan.enabled = "true"` (Automatic Analysis ON), branch `main` at `ea22baf5c8560df7eb03fbdf83ee66329d98be55`, analysis `524fc4d4-15bc-496b-8d52-2a2d3a4e8cf2` (2026-12-19 12:56:49 UTC), `sonar.leak.period = "previous_version"`, `history = 1`.
- **Why Quality Gate returned `NONE`:** Because only 1 analysis exists under `previous_version`, so SonarCloud has no New Code period yet. Once a 2nd commit lands on `main` (e.g., merging the fixture blocker PR), Automatic Analysis runs Analysis #2 and activates New Code / Quality Gate evaluation.
- **Total open findings: 213** (`200 CODE_SMELL`, `9 BUG`, `4 VULNERABILITY`, `0 SECURITY_HOTSPOT`).
- **13 eligible `src/v4` implementation findings** (outside `/tests/`, tracked, with line numbers):

| Issue key | Type | Rule | Severity | Location | Pilot Role |
|---|---|---|---|---|---|
| `AaKOYPClJ7EgO8WEgFJt` | CODE_SMELL | `typescript:S7737` | MINOR | `src/v4/core/json-schema-generator.ts:104` | Initial clean smoke fix |
| `AaKOYPDRJ7EgO8WEgFJ1` | CODE_SMELL | `typescript:S7737` | MINOR | `src/v4/core/to-json-schema.ts:216` | Clean smell fix |
| `AaKOYPDMJ7EgO8WEgFJ0` | CODE_SMELL | `typescript:S8786` | MAJOR | `src/v4/core/util.ts:506` | ReDoS regex fix |
| `AaKOYPBvJ7EgO8WEgFJj` | BUG | `typescript:S2871` | CRITICAL | `src/v4/classic/from-json-schema.ts:243` | Real bug fix |
| `AaKOYPB8J7EgO8WEgFJk` | BUG | `typescript:S3923` | MAJOR | `src/v4/locales/he.ts:191` | Real bug fix |
| `AaKOYPDCJ7EgO8WEgFJu` | BUG | `typescript:S6544` | MAJOR | `src/v4/core/schemas.ts:273` | Real bug fix |
| `AaKOYPDCJ7EgO8WEgFJv` | BUG | `typescript:S9383` | MAJOR | `src/v4/core/schemas.ts:1859` | Real bug fix |
| `AaKOYPDCJ7EgO8WEgFJw` | BUG | `typescript:S4335` | CRITICAL | `src/v4/core/schemas.ts:3635` | Real bug fix |
| `AaKOYPDCJ7EgO8WEgFJx` | BUG | `typescript:S4335` | CRITICAL | `src/v4/core/schemas.ts:3636` | Real bug fix |
| `AaKOYPDgJ7EgO8WEgFJ2` | VULNERABILITY | `typescript:S1523` | CRITICAL | `src/v4/core/compile.ts:274` | JIT `new Function` — honest escalation candidate |
| `AaKOYPDgJ7EgO8WEgFJ3` | VULNERABILITY | `typescript:S1523` | CRITICAL | `src/v4/core/compile.ts:275` | JIT `new Function` — honest escalation candidate |
| `AaKOYPDEJ7EgO8WEgFJy` | VULNERABILITY | `typescript:S1523` | CRITICAL | `src/v4/core/doc.ts:46` | JIT `new Function` — honest escalation candidate |
| `AaKOYPDEJ7EgO8WEgFJz` | VULNERABILITY | `typescript:S1523` | CRITICAL | `src/v4/core/doc.ts:50` | JIT `new Function` — honest escalation candidate |

### Existing Scanner Blocker (`pilot/reserved-url-fixture`)
Tirion flags URL userinfo / HTTP Basic Auth password in the original npm fixture at `src/v4/classic/tests/string.test.ts:406`. A local commit `4124002` on `pilot/reserved-url-fixture` (worktree `state/fixture.0ZA8ul`) swaps that fixture URL to `example.com` while preserving URL userinfo parsing; it passed all 2,100 selected tests and unmodified `tirion secrets scan .`. Inspect and get user approval before merging/pushing to `zod-pilot` `main`; treat strictly as benchmark preparation, never autonomous remediation.

---

## 9. Active Prioritized Roadmap (Before Dec 23, 11:59 PM IST)

1. **[DONE] Establish Zod baseline:** Full paginated inventory (`213` open, `13` eligible `src/v4` findings), confirmed `sonar.autoscan.enabled=true`, explained `Gate=NONE` (`history=1`).
2. **[DONE] Harden execution:** Extracted `buildMinimalTestEnv` and isolated `GitWorktreeManager.runTests`, `preflight.ts`, and `review.ts` with temp `HOME` + secret-stripping regression test.
3. **[DONE] Constrain live work:** Added typed `--issue-keys` / `NIGHTSHIFT_ISSUE_KEYS` allowlist across `policy.ts`, `config.ts`, `cli.ts`, `night-shift.ts`, and `preflight.ts` with unit + preflight tests.
4. **[NEXT] Resolve Zod fixture blocker & merge `refactor/streamline-shift`:**
   - Inspect `sonarshift-zod-pilot/state/fixture.0ZA8ul` (`git diff main...HEAD`, `../../tools/test.sh`, `tirion secrets scan .`).
   - With user approval: (a) merge `refactor/streamline-shift` → `nightshift-crew` `main` & push to verify green CI + unmodified SonarCloud Quality Gate `OK`, and (b) merge `pilot/reserved-url-fixture` → `ArnavMohan65/zod-pilot` `main` & push to trigger Analysis #2 and unblock secret scanning.
5. **Scoped Zod Pilot Execution & Measurement:**
   - Run `preflight` with `--issue-keys` targeting 1–2 clean `S7737` smells first (`AaKOYPClJ7EgO8WEgFJt`, `AaKOYPDRJ7EgO8WEgFJ1`), then 2–3 real bugs/smells (`S3923`, `S2871`, `S8786`), plus optionally 1 `S1523` JIT vulnerability (`AaKOYPDgJ7EgO8WEgFJ2`) to demonstrate honest escalation.
   - Count confirmed resolution ONLY after accepted changes pass all 2,100 tests AND SonarCloud `main` reanalysis confirms resolution.
6. **Final Submission & Demo Polish:**
   - Ensure visible Tirion-authored commit(s) on `nightshift-crew` for Sonar's 25-pt rubric.
   - Update README disclosures & check clean-checkout `npm ci --ignore-scripts` reproducibility.
   - Record ≤ 3-minute demo video: problem (0–20s), building with Tirion (20–40s), agent handoffs (40–65s), genuine live kill & checkpoint recovery (65–105s), autonomous PRs & independent escalation (105–135s), overnight & independent Zod benchmark evidence (135–165s), morning report (165–180s). Label each run clearly—never splice into a false continuous timeline.
   - Publish social posts (X/LinkedIn) and submit hackathon form before Dec 23, 11:59 PM IST.

Example Zod pilot preflight command (does not launch a shift):
```bash
(
  cd /home/mohit/projects/nightshift-crew || exit 1
  export PILOT_ROOT=/home/mohit/projects/sonarshift-zod-pilot
  export TARGET_REPO_PATH="$PILOT_ROOT/target" TARGET_BASE_BRANCH=main
  export TARGET_TEST_COMMAND="$PILOT_ROOT/tools/test.sh"
  export SONAR_PROJECT_KEY=ArnavMohan65_zod-pilot SONAR_ORGANIZATION=arnavmohan65
  export NIGHTSHIFT_STATE_DIR="$PILOT_ROOT/state/sonarshift"
  export NIGHTSHIFT_RUNS_DIR="$PILOT_ROOT/state/runs"
  export NIGHTSHIFT_MAX_PRS_PER_SHIFT=1 NIGHTSHIFT_DRY_RUN=true NIGHTSHIFT_CREATE_PRS=false
  npm run nightshift -- preflight --issue-keys AaKOYPClJ7EgO8WEgFJt,AaKOYPDRJ7EgO8WEgFJ1
)
```

---

## 10. Standard Verification Commands
Run from `/home/mohit/projects/nightshift-crew` before every commit/push (and test `npm ci --ignore-scripts` in a clean checkout whenever dependencies change):

```bash
npm run typecheck
npm run test:coverage
npm run build
/home/mohit/.local/bin/tirion secrets scan .
git diff --check
```
