// GitHub parses a `run:` script that contains `${{ }}` as one expression and
// refuses any over 21,000 characters: "Exceeded max expression length 21000".
// The error rejects the CALLER's whole workflow, so every consumer's batch
// stops starting at once (rust-update, 2026-12-20). Long scripts read
// context through env vars ($GITHUB_REPOSITORY, an env: entry) instead.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const LIMIT = 21000;
const lines = readFileSync(new URL("./.github/workflows/rust-update.yml", import.meta.url), "utf8").split("\n");

test("no run script that contains an expression reaches GitHub's 21,000-character limit", () => {
  let checked = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(\s*)(- )?run: [|>]/);
    if (!m) continue;
    const indent = m[1].length + (m[2] ? 2 : 0);
    const body = [];
    for (let j = i + 1; j < lines.length; j++) {
      if (lines[j].trim() !== "" && lines[j].search(/\S/) <= indent) break;
      body.push(lines[j]);
    }
    const script = body.join("\n");
    checked++;
    if (!script.includes("${{")) continue;
    assert.ok(
      script.length < LIMIT,
      `line ${i + 1}: a ${script.length}-character run script contains \${{ }}; read it from an env var instead`,
    );
  }
  assert.ok(checked > 5, "expected to find the workflow's run scripts");
});
