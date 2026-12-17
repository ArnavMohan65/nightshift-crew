# SonarShift (`nightshift-crew`)

**Overnight Autonomous SonarQube & Security Remediation Crew** built for the **WeMakeDevs Night Shift Hackathon** using **Future AGI Omega** (`@future-agi/omega-core`) and **Sonar Tirion** + **SonarQube Cloud (Vortex)**.

SonarShift wakes up on a schedule (or runs continuously for a 6+ hour night shift), scans your SonarQube Cloud security vulnerabilities, hotspots, bugs, and code smells, and runs a crash-safe multi-agent crew that plans minimal fixes, supervises **Sonar Tirion** in headless mode inside isolated git worktrees, verifies every patch with tests + `tirion secrets` + blast-radius guardrails + Sonar Vortex, opens idempotent Pull Requests, and leaves an honest **Morning Handover Report** (`MORNING_REPORT.md`).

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
   - If the process receives `SIGINT`, `SIGTERM`, or `kill -9` mid-run, restarting with `npm run nightshift -- resume <shiftId>` skips already-completed issues and resumes the in-flight issue's Omega `threadId` from its exact saved checkpoint—with zero duplicate PRs and a full recovery audit trail in `MORNING_REPORT.md`.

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
npm run nightshift -- run \
  --target-repo /path/to/target-repo \
  --project-key your-sonar-project-key \
  --duration-minutes 360 \
  --poll-seconds 300
```

### Pull-the-Plug Crash Recovery Demo
```bash
# 1. Start a shift with an explicit ID
npm run nightshift -- run --shift-id shift-demo-01 --target-repo /path/to/target-repo --duration-minutes 30

# 2. Interrupt mid-run (Ctrl+C or kill -9)

# 3. Resume from exact Omega SQLite checkpoint (zero duplicate work)
npm run nightshift -- resume shift-demo-01
```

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
