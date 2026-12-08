// Characterization tests for ftl-format.js. Run: node --test scripts/stylelint/ftl-format/ftl-format.test.js
//
// The golden (__fixtures__/stress.expected.ftl) pins CURRENT behaviour, known bugs
// included (tagged "KNOWN BUG #n" in the input). After an intentional formatter change,
// regenerate it and review the diff:
//   node scripts/stylelint/ftl-format/ftl-format.js \
//     scripts/stylelint/ftl-format/__fixtures__/stress.input.ftl --max-width=120 \
//     > scripts/stylelint/ftl-format/__fixtures__/stress.expected.ftl

"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const SCRIPT = path.join(__dirname, "ftl-format.js");
const FIXTURES = path.join(__dirname, "__fixtures__");
const REPO_ROOT = path.resolve(__dirname, "../../..");
const WIDTH = 120;

function run(input, width = WIDTH) {
  // The script calls main() on require, so drive it through its CLI (--stdin) exactly
  // as the PostToolUse hook and lint-staged do.
  return spawnSync(process.execPath, [SCRIPT, "--stdin", `--max-width=${width}`], {
    input,
    encoding: "utf8",
  });
}

function format(input, width) {
  const result = run(input, width);
  assert.equal(result.status, 0, `formatter exited ${result.status}: ${result.stderr}`);
  return result.stdout;
}

const readFixture = (name) => fs.readFileSync(path.join(FIXTURES, name), "utf8");

test("stress fixture matches golden", () => {
  const input = readFixture("stress.input.ftl");
  const expected = readFixture("stress.expected.ftl");
  assert.equal(
    format(input),
    expected,
    "output differs from __fixtures__/stress.expected.ftl -- if the change is intentional, regenerate the golden (see header of this file) and review the diff",
  );
});

test("stress golden is idempotent", () => {
  const expected = readFixture("stress.expected.ftl");
  assert.equal(format(expected), expected);
});

test("every real template is idempotent", () => {
  const templates = fs
    .globSync(["bricks/*/src/**/*.ftl", "themes/wibank-theme/src/**/*.ftl"], { cwd: REPO_ROOT })
    .filter((f) => !f.includes("node_modules"));
  assert.ok(templates.length > 0, "no templates found");
  for (const rel of templates) {
    const once = format(fs.readFileSync(path.join(REPO_ROOT, rel), "utf8"));
    assert.equal(format(once), once, `not idempotent: ${rel}`);
  }
});

test("empty input yields empty output", () => {
  assert.equal(format(""), "");
});

test("CRLF input stays uniformly CRLF (was KNOWN BUG #7)", () => {
  const input = '<div class="a" data="bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb">x</div>\r\n<span>y</span>\r\n';
  const out = format(input, 40);
  assert.ok(out.includes('<div\r\n  class="a"\r\n'), "formatter-inserted breaks use CRLF");
  assert.ok(!/[^\r]\n/.test(out), "no bare LF anywhere");
});

test("import sorting: local before node_modules, by alias, CRLF kept", () => {
  const input =
    '<#import "*/node_modules/@x/b/src/freemarkerLibs/modal.ftl" as modal />\r\n' +
    '<#import "*/node_modules/@x/a/src/freemarkerLibs/grid.ftl" as grid />\r\n' +
    '<#import "../../freemarkerLibs/infobox.ftl" as infobox />\r\n';
  assert.equal(
    format(input),
    '<#import "../../freemarkerLibs/infobox.ftl" as infobox />\r\n' +
      '<#import "*/node_modules/@x/a/src/freemarkerLibs/grid.ftl" as grid />\r\n' +
      '<#import "*/node_modules/@x/b/src/freemarkerLibs/modal.ftl" as modal />\r\n',
  );
});

test("import sorting: an import inside a comment is never moved", () => {
  const input =
    "<#--\n" + '  <#import "z.ftl" as z />\n' + '  <#import "a.ftl" as a />\n' + "-->\n" + '<#import "b.ftl" as b />\n';
  assert.equal(format(input), input);
});

const BROKEN_INPUTS = {
  "unterminated attribute quote": '<div class="unterminated\n<span>x</span>\n',
  "unterminated <#if": "<#if x\n<p>y</p>\n",
  "unterminated macro call (KNOWN BUG #8)": "<@macro\ntext with a < sign and a > sign\n",
  "stray closing tag": "</div>\n</#if>\n</@x>\n",
  "nested zero-gap ifs": "<#if a><#if b><#if c>deep</#if></#if></#if>\n",
  "lone angle brackets": "< > <> << >>\n",
  "only a comment opener": "<#--\n",
  "only a tag opener": "<",
};

for (const [name, input] of Object.entries(BROKEN_INPUTS)) {
  test(`does not throw on broken input: ${name}`, () => {
    const result = run(input);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(typeof result.stdout, "string");
  });
}