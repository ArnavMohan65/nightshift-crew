import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";
import { loadConfig } from "../src/config.js";
import { reviewPrs } from "../src/runner/review.js";
import { commitFixture, runGit } from "./git-fixture.js";

it("tests individual snapshots and finds pairwise conflicts without touching the checkout", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "review-fixture-"));
  const file = path.join(dir, "src/order.js");
  try {
    await mkdir(path.dirname(file));
    await writeFile(file, "const fee = 0.03;\n");
    await commitFixture(dir);
    for (const [name, value] of [["a", "0.01"], ["b", "0.02"], ["c", "invalid !"]]) {
      await runGit(dir, "switch", "-c", name, "main");
      await writeFile(file, "const fee = " + value + ";\n");
      await runGit(dir, "commit", "-am", name);
      await runGit(dir, "update-ref", "refs/remotes/origin/nightshift/sonar-" + name, "HEAD");
    }
    await runGit(dir, "switch", "main");
    await writeFile(file, "uncommitted");
    const config = loadConfig({ targetRepoPath: dir }, { TARGET_TEST_COMMAND: "node --check src/order.js" });
    const report = await reviewPrs(config, true, true);
    expect(report.match(/clean \| pass/g)).toHaveLength(2);
    expect(report).toContain("clean | fail");
    expect(report).toContain("Hold");
    expect(report).toContain("confirm pricing rules");
    expect(report.match(/conflict in src\/order.js/g)).toHaveLength(3);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await runCli(["review-prs", "--local", "--target-repo", dir]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("not run"));
    expect(await readFile(file, "utf8")).toBe("uncommitted");
  } finally {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
}, 20000);
