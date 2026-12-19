# SonarShift (`nightshift-crew`) — Agent Rules & Architecture Guide

Single source of truth for all coding agents (**Codex, Claude Code, Gemini/Antigravity, Tirion**) working on **SonarShift**, our MIT-licensed entry for the [WeMakeDevs Night Shift Hackathon](https://www.wemakedevs.org/hackathons/nightshift) (Dec 17–23, 2026 IST, sponsored by Sonar and Future AGI).

> **Before starting work:** Read [README.md](./README.md) and [docs/HANDOFF.md](./docs/HANDOFF.md), then inspect live Git state (`git status -sb`, `git branch -avv`, `git log --oneline -15`). Never print secret values.

---

## 1. Mission & 100-Point Judging Rubric
Build **SonarShift**: an autonomous overnight **SonarQube & Security Remediation Crew** using **Future AGI Omega** (`@future-agi/omega-core`, `@future-agi/omega-memory`) supervising **Sonar Tirion** in headless mode inside isolated git worktrees.

- **25 pts — Tirion & SonarQube Use (Sonar):** Tirion genuinely used to build/improve the repo AND invoked at runtime; SonarQube issues visibly found and fixed; `main` passes the **unmodified** SonarQube Quality Gate on substantive code.
- **25 pts — Omega Framework Use (Future AGI):** Clear multi-agent roles & handoffs, durable `SqliteWorkflowRunStore` checkpointing (`durability: "sync"`) with zero duplicate work after crash recovery, and genuine 6+ hour unattended run logs in `runs/`.
- **20 pts — How Well Both Tools Work Together *(Official Tie-Breaker)*:** Aim for **Best** tier — Omega supervises Tirion CLI headlessly (Recipe 52) and verifies patches against SonarQube Cloud API / MCP + tests + `tirion secrets scan .` in a closed `workflowLoopEdge` retry loop.
- **20 pts — Would a Real Team Leave This Running? (WeMakeDevs):** Isolated worktrees, zero pushes to `main`, blast-radius limits, merge-conflict review, honest escalations.
- **10 pts — Demo Video (≤ 3 minutes):** Shows Tirion + SonarQube, Omega agents, live pull-the-plug crash & resume, and the Morning Report.
- **Bonus Awards:** AirPods 5 (Best Morning Report), Keychron Keyboard (Best Social Post), Apple HomeView Draw (social post + star `future-agi/omega`).

---

## 2. Hard Non-Negotiable Rules & Safety Guardrails
1. **Immutable Run Evidence:** Treat `runs/shift-nightshift-6h/` as immutable—never edit, delete, regenerate, or fabricate any part of it. Preserve newer runs and raw evidence; always use fresh shift IDs for new runs. Never blindly stage untracked `runs/` directories; keep auth outputs, raw Tirion artifacts, SQLite checkpoints, memory stores, caches, and `.env` out of Git.
2. **Unmodified SonarQube Quality Gate:** Never weaken, alter, or bypass the Sonar way Quality Gate, never add `NOSONAR`, and never manipulate exclusions, coverage, or duplication metrics. Keep Vitest line coverage **≥ 85%** across all of `src/` (including `src/cli.ts`).
3. **Zero Secrets:** Never commit secrets, API keys, or `.env` files. Never request tokens in chat. Run `/home/mohit/.local/bin/tirion secrets scan .` before committing.
4. **Package Scope Rule:** Use ONLY official `@future-agi/omega-*` npm packages—**never** install anything from `@omega/*`. Keep `package.json` and `package-lock.json` strictly synchronized so `npm ci --ignore-scripts` passes in CI.
5. **Engineering Standards:** Strict TypeScript (`strict: true`), ESM (`NodeNext`), Node.js `>= 22.18.0`. Prefer small functions, explicit failures, low cognitive complexity, minimal dependencies, and focused tests. Avoid unsafe logging (`tssecurity:S8689`), regex backtracking (`typescript:S8786`), and unpinned GitHub Actions (`githubactions:S7637`).
6. **Remediation Safety:** Always work in isolated `nightshift/sonar-*` git worktrees. Protect `main`, forbidden paths, retry budgets, and PR caps. Never auto-merge, delete branches to manufacture eligible work, or introduce deliberate bugs for a demo. Remember a worktree is not a security sandbox—only execute trusted code with appropriate isolation and never connect production credentials.
7. **Authorization Boundary:** Treat roadmaps in `docs/HANDOFF.md` as context, not authorization. Get explicit user approval before external pushes, PR merges, live overnight shifts, or external communications unless already granted. Report uncertainty and failed checks honestly.

---

## 3. Environment & SonarQube Cloud Free Plan Constraints
- **Host:** Helios (Linux/WSL2, user `mohit`, workspace `/home/mohit/projects/`). Use `tmux` on Helios for authorized long runs.
- **LLM & Tirion:** Active model is **`gemini:gemini-3.5-flash`** (`gemini-2.5-flash` is retired for this project). Tirion CLI is `/home/mohit/.local/bin/tirion` using Google provider + SonarQube Docker MCP (`sonarsource/sonarqube-mcp`). **Do NOT pass `--ephemeral`** to Tirion on Linux due to `/tmp` ownership checks.
- **SonarQube Cloud Free Plan (`arnavmohan65` org):**
  - `nightshift-crew` (`ArnavMohan65_nightshift-crew`): **Automatic Analysis OFF** — CI via `.github/workflows/sonar.yml` uploads `coverage/lcov.info`.
  - `nightshift-demo-target` (`ArnavMohan65_nightshift-demo-target`): **Automatic Analysis ON** — scans `main` and PRs automatically.
  - `sonarshift-zod-pilot/target` (`ArnavMohan65_zod-pilot`): Verify actual analysis method before any upload.
  - **Vortex:** Unavailable on this free organization—report accurately and rely on SonarQube Cloud Web API, SonarQube MCP Server, tests, and `tirion secrets scan .`.
- **Workspace Preservation:** Preserve sibling worktrees `nightshift-reconciliation` and `nightshift-target-line-count`. Never commit or publish `/home/mohit/projects/sonarshift-zod-pilot` parent (only use its `target/` git repo). Ignore unrelated `influences` and `grocery-bot`.

---

## 4. Implementation Map (`src/`)
- `src/types.ts`, `src/config.ts` — Zod schemas, shift state, ports, environment & CLI overrides.
- `src/agents/crew-agents.ts` — Omega agents (`triage-planner`, `security-verifier`, `morning-reporter`) guarded by Omega `secretsCheck()` on `input`, `output`, `tool_call`, and `tool_result`.
- `src/workflow/remediation-workflow.ts` — Omega `defineWorkflow` graph (`input → triage_planner → prepare_branch → tirion_solver → verify_gate → verifier_review → evaluate_verdict → [workflowLoopEdge retry | publish_pr | escalate_issue] → output`) + `workflowToMermaid`.
- `src/integrations/tirion-worker.ts` — Supervised headless Tirion worker (Recipe 52), JSONL/result capture, timeouts, secret scanning, and Vortex diagnostics.
- `src/integrations/sonarqube.ts`, `src/integrations/pr-analysis.ts` — Paginated SonarCloud issues, hotspots, measures, quality gates, and direct PR/SHA analysis checks (distinguishing pending, stale, missing, and failed states).
- `src/integrations/git-workspace.ts`, `src/guardrails/policy.ts` — Isolated git worktrees, reviewed-tree identity binding, idempotent PR creation, priority ranking, and blast-radius enforcement.
- `src/persistence/shift-store.ts`, `src/persistence/remediation-memory.ts` — Atomic `state.json`, timestamped `run.jsonl`/`run.log`, and cross-shift Omega `FileMemoryStore`.
- `src/runner/night-shift.ts`, `src/runner/preflight.ts`, `src/runner/review.ts` — `SqliteWorkflowRunStore` synchronous checkpointing, recovery, preflight checks, and disposable-mirror PR merge/conflict review with idle caching.
- `src/reporting/morning-report.ts`, `src/reporting/dashboard.ts`, `src/scheduler/cron.ts`, `src/cli.ts` — `MORNING_REPORT.md`/`morning-report.json`, local HTML replay/watch dashboard, UTC 5-field cron scheduler (Recipe 41), and CLI (`run`, `resume`, `schedule`, `status`, `report`, `doctor`, `diagram`, `dashboard`, `preflight`, `review-prs`).

---

## 5. Standard Verification Commands
Run from `/home/mohit/projects/nightshift-crew` before every commit/push (and test `npm ci --ignore-scripts` in a clean checkout whenever dependencies change):

```bash
npm run typecheck
npm run test:coverage
npm run build
/home/mohit/.local/bin/tirion secrets scan .
git diff --check
```
