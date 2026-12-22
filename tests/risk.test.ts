import { describe, expect, it } from "vitest";
import { assessRisk } from "../src/guardrails/risk.js";

describe("assessRisk diff risk scanner", () => {
  it("flags pricing rules for fee modification in src", () => {
    const diff = [
      "diff --git a/src/price.js b/src/price.js",
      "index 1234..5678 100644",
      "--- a/src/price.js",
      "+++ b/src/price.js",
      "@@ -1,3 +1,3 @@",
      "-    return Math.round(amountCents * 0.029);",
      "+    return Math.round(amountCents * 0.015);"
    ].join("\n");
    expect(assessRisk(diff)).toEqual(["confirm pricing rules"]);
  });

  it("does not flag pricing rules when fee modification is inside test files only", () => {
    const diff = [
      "diff --git a/tests/ledger.test.js b/tests/ledger.test.js",
      "index 1234..5678 100644",
      "--- a/tests/ledger.test.js",
      "+++ b/tests/ledger.test.js",
      "@@ -1,3 +1,3 @@",
      "-    return Math.round(amountCents * 0.029);",
      "+    return Math.round(amountCents * 0.015);"
    ].join("\n");
    expect(assessRisk(diff)).toEqual([]);
  });

  it("flags confirm endpoint change for http to https change in src", () => {
    const diff = [
      "diff --git a/src/api.js b/src/api.js",
      "index 1234..5678 100644",
      "--- a/src/api.js",
      "+++ b/src/api.js",
      "@@ -1,3 +1,3 @@",
      "-const endpoint = 'http://api.example.com';",
      "+const endpoint = 'https://api.example.com';"
    ].join("\n");
    expect(assessRisk(diff)).toEqual(["confirm endpoint change"]);
  });

  it("flags createHash and createCipheriv", () => {
    const diffHash = [
      "diff --git a/src/crypto.js b/src/crypto.js",
      "--- a/src/crypto.js",
      "+++ b/src/crypto.js",
      "@@ -1,3 +1,3 @@",
      "+const h = createHash('sha256');"
    ].join("\n");
    expect(assessRisk(diffHash)).toEqual(["check digest compatibility"]);

    const diffCipher = [
      "diff --git a/src/crypto.js b/src/crypto.js",
      "--- a/src/crypto.js",
      "+++ b/src/crypto.js",
      "@@ -1,3 +1,3 @@",
      "+const c = createCipheriv('aes-256-gcm', key, iv);"
    ].join("\n");
    expect(assessRisk(diffCipher)).toEqual(["review encryption format and compatibility"]);
  });

  it("does not flag harmless changes such as Math.random to crypto.randomInt or removed if", () => {
    const diffRandom = [
      "diff --git a/src/util.js b/src/util.js",
      "--- a/src/util.js",
      "+++ b/src/util.js",
      "@@ -1,3 +1,3 @@",
      "-const r = Math.random();",
      "+const r = crypto.randomInt(100);"
    ].join("\n");
    expect(assessRisk(diffRandom)).toEqual([]);

    const diffIf = [
      "diff --git a/src/util.js b/src/util.js",
      "--- a/src/util.js",
      "+++ b/src/util.js",
      "@@ -1,4 +1,2 @@",
      "-if (true) {",
      "-  doSomething();",
      "-}"
    ].join("\n");
    expect(assessRisk(diffIf)).toEqual([]);
  });

  it("only starts a new file section at the beginning of a line", () => {
    const diff = [
      "diff --git a/src/fees.js b/src/fees.js",
      "+// diff --git a/tests/x.test.js b/tests/x.test.js",
      "+export const fee = 0.015;"
    ].join("\n");
    expect(assessRisk(diff)).toEqual(["confirm pricing rules"]);
  });

  it("does not flag pricing when '+++ b/src/price.js' is the only line containing pricing words", () => {
    const diff = "+++ b/src/price.js\n";
    expect(assessRisk(diff)).toEqual([]);
  });
});
