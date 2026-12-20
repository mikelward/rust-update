// The report job: one open issue per consumer while its batch is failing,
// mentioning and assigned to the repository owner, closed by the next clean
// run. Ported from npm-update#80; the step's script runs here against a fake
// gh that serves the open-issue list and records every call.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const workflow = readFileSync(new URL("./.github/workflows/rust-update.yml", import.meta.url), "utf8");
const job = workflow.slice(workflow.indexOf("\n  report:\n"));
const script = job
  .slice(job.indexOf("        run: |\n") + "        run: |\n".length)
  .replace(/^ {10}/gm, "");

test("the report job is the last job and runs after both, failed or not, but not when cancelled", () => {
  assert.ok(workflow.indexOf("\n  report:\n") > workflow.indexOf("\n  publish:\n"));
  assert.match(job, /^    needs: \[update, publish\]$/m);
  assert.match(job, /^    if: always\(\) && !cancelled\(\)$/m);
  assert.match(job, /^    permissions:\n      issues: write\n    steps:$/m);
  assert.match(job, /^          UPDATE_RESULT: \$\{\{ needs\.update\.result \}\}$/m);
  assert.match(job, /^          PUBLISH_RESULT: \$\{\{ needs\.publish\.result \}\}$/m);
});

const report = (env, issues = []) => {
  const tmp = mkdtempSync(join(tmpdir(), "rust-update-report-"));
  try {
    const bin = join(tmp, "bin");
    mkdirSync(bin);
    const calls = join(tmp, "calls.txt");
    writeFileSync(join(tmp, "issues.json"), JSON.stringify(issues));
    writeFileSync(
      join(bin, "gh"),
      `#!/bin/sh
printf '%s\\n' "$*" >> '${calls}'
case "$*" in
  *"issues?state=open"*) cat '${join(tmp, "issues.json")}' ;;
  *"--jq .number"*) echo 12 ;;
esac
`,
      { mode: 0o755 },
    );
    writeFileSync(calls, "");
    execFileSync("bash", ["-c", script], {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        GITHUB_WORKFLOW: "rust update",
        GITHUB_REPOSITORY_OWNER: "example",
        GITHUB_REPOSITORY: "example/app",
        GITHUB_SERVER_URL: "https://github.com",
        GITHUB_RUN_ID: "99",
        GITHUB_STEP_SUMMARY: join(tmp, "summary.md"),
        ...env,
      },
    });
    return readFileSync(calls, "utf8").trim().split("\n").filter(Boolean);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
};
const run = "https://github.com/example/app/actions/runs/99";
const open = [
  { number: 5, title: "rust update is failing", pull_request: { url: "x" } },
  { number: 7, title: "rust update is failing" },
];

test("a failure opens an issue that mentions the owner and assigns it to them", () => {
  const calls = report({ UPDATE_RESULT: "failure", PUBLISH_RESULT: "skipped" });
  const create = calls.find((c) => c.startsWith("api repos/example/app/issues -f title="));
  assert.ok(create, calls.join("\n"));
  assert.ok(create.includes("title=rust update is failing"));
  assert.ok(create.includes(`@example the dependency update failed (the update job): ${run}`));
  assert.equal(calls.at(-1), "api repos/example/app/issues/12/assignees -f assignees[]=example");
});

test("another failure comments on the open issue, not a pull request", () => {
  const calls = report({ UPDATE_RESULT: "success", PUBLISH_RESULT: "failure" }, open);
  assert.ok(!calls.some((c) => c.includes("-f title=")));
  assert.ok(calls.includes(`api repos/example/app/issues/7/comments -f body=@example it failed again (the publish job): ${run}`));
  assert.equal(calls.at(-1), "api repos/example/app/issues/7/assignees -f assignees[]=example");
});

test("a timed-out job counts as a failure", () => {
  const calls = report({ UPDATE_RESULT: "cancelled", PUBLISH_RESULT: "skipped" });
  assert.ok(calls.some((c) => c.includes("-f title=")));
});

test("a clean run closes the open issue, with or without a batch", () => {
  for (const publish of ["success", "skipped"]) {
    const calls = report({ UPDATE_RESULT: "success", PUBLISH_RESULT: publish }, open);
    assert.ok(calls.includes(`api repos/example/app/issues/7/comments -f body=Fixed: ${run} succeeded.`));
    assert.equal(calls.at(-1), "api -X PATCH repos/example/app/issues/7 -f state=closed -f state_reason=completed");
  }
});

test("a clean run with no open issue does nothing", () => {
  const calls = report({ UPDATE_RESULT: "success", PUBLISH_RESULT: "skipped" });
  assert.deepEqual(calls, ["api repos/example/app/issues?state=open&per_page=100&page=1"]);
});
