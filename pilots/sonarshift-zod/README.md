# SonarShift local Zod pilot

The target is the licensed TypeScript source, manifest and license from the cached zod@4.6.7 npm release. Its SHA-512 matched the local npm registry metadata. The local import commit a9c88bd has no remote. This is a release snapshot, separate from upstream Git history.

Run these commands from this directory to repeat the checks.

    (cd target && ../tools/test.sh)
    env -i PATH="$PATH" HOME="$PWD/state" node --import ../nightshift-crew/node_modules/tsx/dist/loader.mjs tools/check.mjs

See v4-tests.log for the Vitest run and baseline.log for the SonarShift worktree checks. The pilot runs v4 runtime tests against TypeScript source, with Vitest 5.1.2 from a local toolchain. It omits three suites requiring recheck, @web-std/file and @seriousme/openapi-schema-validator. It does not check types or run the full upstream CI matrix. The wrapper clears inherited test variables and gives tests a temporary home. Filesystem and network isolation require a separate sandbox.

The scanner preview is local. Only use tools/scan-baseline.sh --upload after creating a dedicated manual SonarQube Cloud project in arnavmohan65 with key ArnavMohan65_zod-pilot and main as its branch. It uploads analysis for src/v4 using the CLI or npx @sonar/scan. Keep the token private. Never point this scan at the submission or demo project.

Before any remediation, record the baseline and select maintainability findings. Run on a separate disposable checkout without publishing. Keep the baseline tests unchanged, compare outcomes and check for new findings on reanalysis. Count a fix only if its finding disappears, the patch passes review and the tests still pass. Report retries, escalations and regressions separately.
