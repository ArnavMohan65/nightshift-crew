import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

export async function runGit(cwd: string, ...args: string[]): Promise<void> {
  await run("git", args, { cwd });
}

export async function commitFixture(cwd: string): Promise<void> {
  await runGit(cwd, "init", "-b", "main");
  await runGit(cwd, "config", "user.email", "nightshift@example.com");
  await runGit(cwd, "config", "user.name", "SonarShift Bot");
  await runGit(cwd, "add", "-A");
  await runGit(cwd, "commit", "-m", "initial commit");
}
