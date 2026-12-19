// close_superseded(): a newer batch PR closes the earlier ones it
// supersedes. Shared verbatim with mikelward/gradle-update.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const workflow = readFileSync(".github/workflows/rust-update.yml", "utf8");

// Runs the real close_superseded() from the workflow text against a stub
// `gh` that serves canned PR lists and commit authors and logs every call.
function runCloseSuperseded({ prs, commits, failClose = false, branch = "deps/update-2026-12-20", pr = "9" }) {
  const start = workflow.indexOf("batch_key() {");
  assert.notEqual(start, -1, "batch_key() not found in rust-update.yml");
  const fnStart = workflow.indexOf("close_superseded() {", start);
  assert.notEqual(fnStart, -1, "close_superseded() not found in rust-update.yml");
  const end = workflow.indexOf("\n          }\n", fnStart);
  assert.notEqual(end, -1, "close_superseded()'s closing brace not found");
  const fn = workflow.slice(start, end + "\n          }".length).replace(/^ {10}/gm, "");
  const dir = mkdtempSync(join(tmpdir(), "rust-update-supersede-"));
  try {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(dir, "prs.txt"), prs.join("\n") + (prs.length ? "\n" : ""));
    for (const [n, c] of Object.entries(commits)) writeFileSync(join(dir, `commits-${n}.txt`), Array.isArray(c) ? c.map((a) => `${a}\n`).join("") : `bot\n${"person\n".repeat(c)}`);
    // The stub applies no jq: it returns what the real --jq would print.
    writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash
echo "$*" >> "${dir}/calls.log"
case "$*" in
  *"pulls?state=open"*) cat "${dir}/prs.txt" ;;
  *"/commits?"*) a="$*"; n=\${a#*pulls/}; n=\${n%%/*}; cat "${dir}/commits-$n.txt" ;;
  *"-X PATCH"*) ${failClose ? "exit 1" : "true"} ;;
  *) true ;;
esac
`);
    chmodSync(join(bin, "gh"), 0o755);
    const summary = join(dir, "summary.md");
    const script = `set -eo pipefail\n${fn}\nexport BRANCH=${branch}\nclose_superseded\necho DONE\n`;
    const out = execFileSync("bash", ["-c", script], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_REPOSITORY: "o/r", DEFAULT_BRANCH: "main", GITHUB_STEP_SUMMARY: summary, pr },
    });
    const read = (f) => { try { return readFileSync(join(dir, f), "utf8"); } catch { return ""; } };
    return { out, calls: read("calls.log"), summary: read("summary.md") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a new batch closes an earlier bot-only batch PR, says why, and deletes its branch", () => {
  const { out, calls, summary } = runCloseSuperseded({ prs: ["7 deps/update-2026-12-19"], commits: { 7: 0 } });
  assert.match(out, /DONE/);
  assert.match(calls, /-X POST repos\/o\/r\/issues\/7\/comments -f body=Superseded by #9, a newer batch\./);
  assert.match(calls, /-X PATCH repos\/o\/r\/pulls\/7 -f state=closed/);
  assert.match(calls, /-X DELETE repos\/o\/r\/git\/refs\/heads\/deps\/update-2026-12-19/);
  assert.match(summary, /Closed PR #7, superseded by #9\./);
});

test("an earlier batch PR carrying a person's commit stays open", () => {
  const { calls, summary } = runCloseSuperseded({ prs: ["7 deps/update-2026-12-19"], commits: { 7: 1 } });
  assert.doesNotMatch(calls, /-X PATCH/);
  assert.doesNotMatch(calls, /-X DELETE/);
  assert.match(summary, /PR #7 has commits not from a bot, so it stays open beside #9\./);
});

test("a close that fails keeps the branch and never stops the run", () => {
  const { out, calls } = runCloseSuperseded({ prs: ["7 deps/update-2026-12-19"], commits: { 7: 0 }, failClose: true });
  assert.match(out, /Could not close PR #7, which #9 supersedes\./);
  assert.match(out, /DONE/);
  assert.doesNotMatch(calls, /-X DELETE/);
});

test("with no earlier batch open, nothing is closed", () => {
  const { out, calls } = runCloseSuperseded({ prs: [], commits: {} });
  assert.match(out, /DONE/);
  assert.doesNotMatch(calls, /-X (POST|PATCH|DELETE)/);
});

test("a rerun of an older run never closes a newer batch", () => {
  // Yesterday's run, rerun today, still names yesterday's branch.
  const { calls } = runCloseSuperseded({ branch: "deps/update-2026-12-19", prs: ["8 deps/update-2026-12-20"], commits: { 8: 0 } });
  assert.doesNotMatch(calls, /pulls\/8\/commits/);
  assert.doesNotMatch(calls, /-X (POST|PATCH|DELETE)/);
});

test("within a day, a batch closes the lower-numbered PRs and leaves higher ones", () => {
  const { calls } = runCloseSuperseded({
    branch: "deps/update-2026-12-20-run12-1",
    pr: "20",
    prs: ["7 deps/update-2026-12-20", "8 deps/update-2026-12-20-run9-2", "25 deps/update-2026-12-20-run30-1"],
    commits: { 7: 0, 8: 0, 25: 0 },
  });
  assert.match(calls, /-X PATCH repos\/o\/r\/pulls\/7 /);
  assert.match(calls, /-X PATCH repos\/o\/r\/pulls\/8 /);
  assert.doesNotMatch(calls, /pulls\/25/);
});

test("a plain-date branch reused after a fallback still closes that fallback", () => {
  // The second run of the day used a fallback branch and deleted the
  // plain one; the third reuses the plain name with a newer PR.
  const { calls } = runCloseSuperseded({
    branch: "deps/update-2026-12-20",
    pr: "30",
    prs: ["20 deps/update-2026-12-20-run12-1"],
    commits: { 20: 0 },
  });
  assert.match(calls, /-X PATCH repos\/o\/r\/pulls\/20 -f state=closed/);
});

test("the earlier-batch query reads every page", () => {
  assert.match(workflow, /gh api --paginate "repos\/\$\{GITHUB_REPOSITORY\}\/pulls\?state=open&base=/);
});

test("a person's commit past the first page of commits keeps the PR open", () => {
  const authors = [...Array(150).fill("bot"), "person"];
  const { calls, summary } = runCloseSuperseded({ prs: ["7 deps/update-2026-12-19"], commits: { 7: authors } });
  assert.match(calls, /api --paginate repos\/[^ ]*\/pulls\/7\/commits/);
  assert.doesNotMatch(calls, /-X (POST|PATCH|DELETE)/);
  assert.match(summary, /PR #7 has commits not from a bot, so it stays open beside #9\./);
});

test("a PR with more commits than GitHub lists stays open", () => {
  const { calls, summary } = runCloseSuperseded({ prs: ["7 deps/update-2026-12-19"], commits: { 7: Array(250).fill("bot") } });
  assert.doesNotMatch(calls, /-X (POST|PATCH|DELETE)/);
  assert.match(summary, /PR #7 has more commits than GitHub lists, so it stays open beside #9\./);
});

test("a branch that isn't a batch name is never closed", () => {
  const { calls } = runCloseSuperseded({ prs: ["7 deps/update-old-thing", "8 deps/update-2026-12-01-manual"], commits: { 7: 0, 8: 0 } });
  assert.doesNotMatch(calls, /-X (POST|PATCH|DELETE)/);
});

test("the earlier-batch query skips today's branch, other bases and forks", () => {
  assert.match(workflow, /pulls\?state=open&base=\$\{DEFAULT_BRANCH\}/);
  assert.match(workflow, /\.head\.repo\.full_name == env\.GITHUB_REPOSITORY and \(\.head\.ref \| startswith\("deps\/update-"\)\) and \.head\.ref != env\.BRANCH/);
});
