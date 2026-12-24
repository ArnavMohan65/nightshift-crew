import {execFile} from "node:child_process";
import {promisify} from "node:util";
import path from "node:path";
import assert from "node:assert/strict";
import {baseline} from "../../nightshift-crew/src/runner/preflight.ts";
import {GitWorktreeManager} from "../../nightshift-crew/src/integrations/git-workspace.ts";
const root = path.resolve(import.meta.dirname, "..");
const targetRepoPath = path.join(root, "target");
const config = {targetRepoPath, targetBaseBranch:"main", targetTestCommand:path.join(root, "tools/test.sh")};
const sha = await baseline(config);
console.log("SonarShift baseline passed", sha);
const git = new GitWorktreeManager(targetRepoPath, "main",path.join(root,"state"));
const checkout = path.join(root,"state/check-"+process.pid);
const run = async (...args) => (await promisify(execFile)("git",["-C",targetRepoPath,...args])).stdout.trim();
await run("worktree","add","--detach",checkout,sha);
try {
  const before = await git.stageCandidate(checkout);
  const result = await git.runTests(checkout,config.targetTestCommand);
  console.log(result.output);
  assert.ok(result.passed);
  assert.equal(await git.stageCandidate(checkout),before);
  assert.equal(before,await run("rev-parse",sha+"^{tree}"));
  console.log("Verified unchanged Git tree after tests",before);
} finally { await run("worktree","remove","--force",checkout); }
