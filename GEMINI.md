# GEMINI.md — SonarShift (`nightshift-crew`) Project Rules & Hackathon Guide

This repository is our entry for the **WeMakeDevs "Night Shift" Hackathon** (Dec 17–23, 2026 IST), sponsored by **Sonar** (Tirion + SonarQube) and **Future AGI** (Omega).

---

## 1. Mission & Winning Target
Build **SonarShift**: an overnight autonomous **SonarQube & Security Remediation Crew** powered by **Future AGI Omega** (`@future-agi/omega-core`) supervising **Sonar Tirion** in headless mode inside isolated git worktrees.

### 100-Point Judging Rubric (Optimize Every Change for This)
- **25 pts — Tirion & SonarQube Use (Sonar):** Tirion must be genuinely used to build/improve this repo AND invoked at runtime; SonarQube issues actively found & fixed; `main` passes the **unmodified** SonarQube Quality Gate on substantive code.
- **25 pts — Omega Framework Use (Future AGI):** Multi-agent roles with clear handoffs, durable state/checkpointing (`SqliteWorkflowRunStore` + `createWorkflowCheckpointer({ durability: "sync" })`) with zero repeated work after restart, and a genuine 6+ hour unattended run backed by readable logs in `runs/`.
- **20 pts — How Well Both Tools Work Together *(Official Tie-Breaker)*:** Aim for the **Best** tier — Omega supervises Tirion CLI headlessly (Recipe 52) AND verifies patches against SonarQube / Vortex / SonarQube MCP + `tirion secrets scan .` + test suite in a closed `workflowLoopEdge` retry loop.
- **20 pts — Would a Real Team Leave This Running? (WeMakeDevs):** Safe guardrails (isolated branches/worktrees, zero pushes to `main`, blast-radius caps, honest escalations when checks fail).
- **10 pts — Demo Video (≤ 3 minutes):** Must show Tirion + SonarQube, Omega agents running, live **pull-the-plug** crash & resume, and the **Morning Report**.
- **Bonus Awards:** AirPods 5 (**Best Morning Report** — `runs/<shiftId>/MORNING_REPORT.md`), Keychron Keyboard (Best Social Post), Apple HomeView Draw (social post + star `future-agi/omega`).

---

## 2. Hard Non-Negotiable Rules (Disqualification Prevention)
1. **NEVER weaken, alter, or bypass the SonarQube Quality Gate** or add `NOSONAR` / disable rules to silence real findings.
2. **NEVER commit secrets, API keys, or `.env` files.** Always run `tirion secrets scan .` before pushing.
3. **NEVER fabricate or stage logs or demos.** The 6-hour run log in `runs/<shiftId>/` and the pull-the-plug test must be 100% genuine.
4. **Package scope rule:** ONLY use `@future-agi/omega-*` packages from npm—**NEVER** install anything from the unrelated `@omega/*` scope.
5. **Dual-tool mandate:** Both **Tirion** and **Omega** must remain central to the project and runtime loop.
6. **Public OSS repo:** Maintain MIT [LICENSE](./LICENSE) and keep [README.md](./README.md) accurate.

---

## 3. SonarQube Cloud Free Plan Compliance
Public repositories are 100% free on SonarQube Cloud (unlimited LOC), with these Free Plan constraints to respect:
- **`nightshift-crew` (this repo):** Turn **Automatic Analysis OFF** in SonarQube Cloud (*Administration → Analysis Method*) so `.github/workflows/sonar.yml` runs CI analysis and uploads `coverage/lcov.info` (needed to clear the 80% coverage Quality Gate).
- **`nightshift-demo-target` (target repo):** Leave **Automatic Analysis ON** so SonarQube Cloud scans `main` and every PR opened by SonarShift automatically with zero CI setup.
- **SonarQube Web API & SonarQube MCP Server:** Fully supported on the Free Plan using a SonarQube Cloud User Token (`SONAR_TOKEN`).
- **Sonar Vortex (`tirion vortex`):** Auto-enables when the SonarQube organization tier supports Vortex and degrades gracefully when unavailable on Free Plan—never treat Vortex unavailability as a hard failure when SonarQube API/MCP + tests + `tirion secrets scan .` pass.

---

## 4. Engineering Standards & Architecture Map
- **Language / Runtime:** TypeScript (`strict: true`), ESM (`NodeNext`), Node.js `>= 22.18.0`.
- **Coverage Target:** Keep Vitest line coverage **≥ 85%** (`npm run test:coverage`) so SonarQube Cloud’s 80% New Code Coverage Quality Gate always passes.
- **Low Cognitive Complexity:** Keep functions small, pure where possible, and cleanly typed to maintain 0 Bugs, 0 Vulnerabilities, 0 Security Hotspots, and minimal Code Smells on SonarQube.
- **Safety Guardrails (in `src/guardrails/policy.ts`):**
  - Never modify `main` directly—always use isolated git worktrees (`nightshift/sonar-<key>`).
  - Enforce `maxPrsPerShift`, `maxFilesPerPr`, `maxDiffLines`, and `forbiddenPaths` (`.env`, `.github/workflows/`, lockfiles).
  - Always run `tirion secrets scan .` and target repo tests before committing or opening a PR.
  - Escalate honestly and clean up temporary branches whenever verification fails after `maxRetriesPerIssue`.

### Key Modules
- `src/agents/crew-agents.ts` — Omega agents (`triage-planner`, `security-verifier`, `morning-reporter`) with `secretsCheck()` guardrails.
- `src/workflow/remediation-workflow.ts` — Omega `defineWorkflow` graph with `workflowLoopEdge` retry loop & Mermaid export.
- `src/integrations/tirion-worker.ts` — Supervised headless Tirion CLI worker (`--prompt`, `--format jsonl`, `--result-file`, `--timeout`) + `tirion secrets scan .` + `tirion vortex status --json`.
- `src/integrations/sonarqube.ts` — SonarQube Cloud REST API client (issues, security hotspots, quality gate, metrics).
- `src/integrations/git-workspace.ts` — Isolated git worktree manager & idempotent `gh pr create`.
- `src/persistence/shift-store.ts` — Atomic `state.json` ledger + timestamped `run.jsonl` / `run.log` in `runs/<shiftId>/`.
- `src/reporting/morning-report.ts` — `MORNING_REPORT.md` & `morning-report.json` generator.
- `src/runner/night-shift.ts` — Continuous overnight runner + Omega SQLite checkpointer crash recovery.

---

## 5. Standard Verification Commands
Run before every push:
```bash
npm run typecheck
npm run test:coverage
npm run build
tirion secrets scan .
```
