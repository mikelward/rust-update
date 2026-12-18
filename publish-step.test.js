// Behavior tests for the publish job's credential check and the tail of its
// "Open the pull request" step: each runs the step's real shell, cut from
// the workflow file, against a fake `gh` that records every call. The
// npm-update and gradle-update twins carry the same tests.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, writeFileSync, chmodSync, rmSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const WORKFLOW = ".github/workflows/rust-update.yml";
const REPORT_FILES = ["report.md", "checks.md", "deps-stat.txt"];
const workflow = readFileSync(WORKFLOW, "utf8");

// The `run: |` block of the step with this exact name, dedented.
function stepScript(name) {
  const lines = workflow.split("\n");
  const at = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  assert.notEqual(at, -1, `step "${name}" not found`);
  const run = lines.findIndex((l, i) => i > at && /^\s*run: \|\s*$/.test(l));
  assert.notEqual(run, -1, `step "${name}" has no run block`);
  const indent = lines[run].search(/\S/);
  const body = [];
  for (let i = run + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() !== "" && l.search(/\S/) <= indent) break;
    body.push(l);
  }
  const strip = Math.min(...body.filter((l) => l.trim()).map((l) => l.search(/\S/)));
  return body.map((l) => l.slice(strip)).join("\n");
}

// From the PR lookup to the end of the step: everything after the branch
// is pushed.
function openPrTail() {
  const script = stepScript("Open the pull request");
  const start = script.indexOf("pr_opened_here=false\n");
  assert.notEqual(start, -1, "the open-PR step's PR lookup was not found");
  return script.slice(start);
}

// A fake gh: logs each call's arguments, one line per call, and answers
// the few calls whose output the step reads.
const FAKE_GH = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_LOG"
case "$*" in
  "api repos/"*"/pulls?head="*) printf '%s\\n' "\${FAKE_EXISTING_PR:-}" ;;
  "pr create"*) echo "https://github.com/o/r/pull/42" ;;
  "api repos/"*"/pulls/"*" --jq .user.login")
    [ -n "\${FAKE_AUTHOR_FAILS:-}" ] && { echo "HTTP 502" >&2; exit 1; }
    printf '%s\\n' "\${FAKE_AUTHOR:-}" ;;
  "api repos/"*" --jq .id")
    if [ -n "\${FAKE_API_ERROR:-}" ]; then echo "$FAKE_API_ERROR" >&2; exit 1; fi
    echo 1 ;;
  "pr view"*) echo false ;;
  "api --paginate --slurp"*) echo '[[{"type":"required_status_checks","parameters":{"strict_required_status_checks_policy":true}}]]' ;;
  "pr edit"*"--body-file"*) cp body.md "$FAKE_BODY" ;;
esac
exit 0
`;

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "publish-step-"));
  const bin = join(dir, "bin");
  spawnSync("mkdir", [bin]);
  writeFileSync(join(bin, "gh"), FAKE_GH);
  chmodSync(join(bin, "gh"), 0o755);
  for (const f of REPORT_FILES) writeFileSync(join(dir, f), "");
  return { dir, bin, log: join(dir, "gh.log"), body: join(dir, "body.out"), out: join(dir, "github_output") };
}

function run(script, box, env) {
  const r = spawnSync("bash", ["-e", "-c", script], {
    cwd: box.dir,
    encoding: "utf8",
    env: {
      PATH: `${box.bin}:${process.env.PATH}`,
      FAKE_LOG: box.log,
      FAKE_BODY: box.body,
      GITHUB_OUTPUT: box.out,
      GITHUB_STEP_SUMMARY: join(box.dir, "summary"),
      GITHUB_REPOSITORY: "o/r",
      GITHUB_REPOSITORY_OWNER: "o",
      ...env,
    },
  });
  const calls = existsSync(box.log) ? readFileSync(box.log, "utf8").trim().split("\n") : [];
  const body = existsSync(box.body) ? readFileSync(box.body, "utf8") : "";
  return { ...r, calls, body };
}

function openPr(env) {
  const box = sandbox();
  try {
    const prelude = [
      "set -euo pipefail",
      'branch=deps/update-2026-12-18 title="Update dependencies" verdict=ok',
      "validated_head=abc123 adopt=\"$ADOPT\"",
    ].join("\n");
    return run(`${prelude}\n${openPrTail()}`, box, {
      CI_WORKFLOW: "ci.yml",
      DEFAULT_TOKEN: "default",
      DEFAULT_BRANCH: "main",
      PASSED: "true",
      REVIEW_FLAGGED: "false",
      NONDEFAULT_TOKEN_USED: "true",
      CREDENTIAL_REJECTED: "false",
      CREDENTIAL_ENVIRONMENT: "rust-update",
      ADOPT: "false",
      ...env,
    });
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
}

const dispatched = (r) => r.calls.some((c) => c.startsWith("workflow run"));
const assigned = (r) => r.calls.some((c) => c.includes("--add-assignee"));

test("a dead credential (HTTP 401) is reported as rejected, not a failure", () => {
  const box = sandbox();
  try {
    const r = run(stepScript("Check the batch credential still works"), box, { FAKE_API_ERROR: "HTTP 401: Bad credentials" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(box.out, "utf8"), "rejected=true\n");
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

test("a working credential is not rejected", () => {
  const box = sandbox();
  try {
    const r = run(stepScript("Check the batch credential still works"), box, {});
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(box.out, "utf8"), "rejected=false\n");
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

test("any other error checking the credential stops the run", () => {
  const box = sandbox();
  try {
    const r = run(stepScript("Check the batch credential still works"), box, { FAKE_API_ERROR: "HTTP 502: Bad Gateway" });
    assert.notEqual(r.status, 0);
    assert.ok(!existsSync(box.out) || readFileSync(box.out, "utf8") === "");
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

test("every step that used the stored credential skips it once the check finds it dead", () => {
  assert.doesNotMatch(workflow, /GH_TOKEN: \$\{\{ env\.PAT \|\| steps\.app-token\.outputs\.token \|\| github\.token \}\}/);
  const credential = workflow.indexOf("- name: Check the batch credential still works");
  const firstUse = workflow.indexOf("steps.credential.outputs.rejected");
  assert.ok(credential !== -1 && credential < firstUse, "the check must run before the first step that reads its answer");
});

test("a rejected credential is named at the top of the body, with where to renew it", () => {
  const r = openPr({ CREDENTIAL_REJECTED: "true", NONDEFAULT_TOKEN_USED: "false" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.body, /^> \[!WARNING\]\n> \*\*The batch credential has expired or been revoked\*\*/);
  assert.match(r.body, /`rust-update` environment/);
});

test("a working credential adds no warning", () => {
  const r = openPr({});
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.body, /\[!WARNING\]/);
});

test("an adopted PR the App opened is not dispatched again or reported as CI not started", () => {
  const r = openPr({ ADOPT: "true", FAKE_EXISTING_PR: "42", FAKE_AUTHOR: "mikelward-update[bot]" });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!dispatched(r), r.calls.join("\n"));
  assert.doesNotMatch(r.body, /CI was not started/);
});

test("an adopted PR GITHUB_TOKEN opened still gets CI dispatched", () => {
  const r = openPr({ ADOPT: "true", FAKE_EXISTING_PR: "42", FAKE_AUTHOR: "github-actions[bot]" });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(dispatched(r), r.calls.join("\n"));
});

test("an adopted PR whose author can't be read still gets CI dispatched", () => {
  const r = openPr({ ADOPT: "true", FAKE_EXISTING_PR: "42", FAKE_AUTHOR_FAILS: "1" });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(dispatched(r), r.calls.join("\n"));
});

test("a clean batch with auto-merge armed asks nobody for review", () => {
  const r = openPr({});
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.calls.some((c) => c.startsWith("pr merge --auto")), r.calls.join("\n"));
  assert.ok(!assigned(r), r.calls.join("\n"));
});

test("a failing batch is assigned to the owner for review", () => {
  const r = openPr({ PASSED: "false" });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(assigned(r), r.calls.join("\n"));
});

test("an armed batch whose CI nothing started is still assigned", () => {
  const r = openPr({ CREDENTIAL_REJECTED: "true", NONDEFAULT_TOKEN_USED: "false", CI_WORKFLOW: "" });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.calls.some((c) => c.startsWith("pr merge --auto")), r.calls.join("\n"));
  assert.ok(assigned(r), r.calls.join("\n"));
});
