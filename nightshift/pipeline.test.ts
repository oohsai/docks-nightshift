import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { McpClient } from "@future-agi/omega-core";
import type { Ask } from "./model.ts";
import { nightShift } from "./pipeline.ts";

function fixtureRepo() {
  const repo = mkdtempSync(join(tmpdir(), "nightshift-fixture-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo });
  git("init", "-q");
  writeFileSync(join(repo, "package.json"), '{"type":"module"}');
  git("add", "package.json");
  git("commit", "-qm", "init");
  mkdirSync(join(repo, "runs"));
  symlinkSync(join(import.meta.dirname, "..", "node_modules"), join(repo, "node_modules"));
  return repo;
}

const e2e = 'import {test} from "node:test";\nimport assert from "node:assert/strict";\nimport {add} from "./add.ts";\ntest("adds",()=>assert.equal(add(2,3),5));\n';

function scripted(bodies: string[]): { ask: Ask; efforts: string[] } {
  const efforts: string[] = [];
  const ask: Ask = async (role, _prompt, effort) => {
    if (role === "orchestrator") return '{"tasks":[{"id":"t1","instructions":"add","files":["src/add.ts"]}]}';
    if (role === "worker") {
      efforts.push(effort);
      const body = bodies[efforts.length - 1] ?? bodies.at(-1);
      return JSON.stringify({ files: [{ path: "src/add.ts", content: `export const add = (a: number, b: number): number => ${body};\n` }] });
    }
    if (role === "verifier") return JSON.stringify({ content: e2e });
    if (role === "judge") return '{"score":9,"reasons":"ok"}';
    return "Add numbers, do not subtract them.";
  };
  return { ask, efforts };
}

test("a failed attempt escalates to high effort and records a lesson", async () => {
  const repo = fixtureRepo();
  const { ask, efforts } = scripted(["a - b", "a + b"]);
  const run = await nightShift({ repo, request: "add two numbers", ask });
  assert.deepEqual(efforts, ["medium", "high"]);
  assert.equal(run.verified, true, JSON.stringify(run.attempts, null, 2));
  assert.match(readFileSync(join(run.dir, "change.patch"), "utf8"), /a \+ b/);
  assert.match(readFileSync(join(repo, "CLAUDE.md"), "utf8"), /do not subtract/);
  assert.match(readFileSync(join(run.dir, "report.md"), "utf8"), /SonarQube did not run/);
  assert.equal(existsSync(join(repo, "src")), false, "the repo itself must stay unchanged");
});

test("two failures give no patch to apply", async () => {
  const run = await nightShift({ repo: fixtureRepo(), request: "add", ask: scripted(["a - b"]).ask });
  assert.equal(run.verified, false);
  assert.equal(existsSync(join(run.dir, "change.patch")), false);
});

test("process.exit in agent code does not count as a pass", async () => {
  const ask = scripted(["a + b;\nprocess.exit(0)"]).ask;
  const run = await nightShift({ repo: fixtureRepo(), request: "add", ask });
  assert.equal(run.verified, false);
});

test("SonarQube issues block verification", async () => {
  const sonar = {
    listTools: async () => [{ name: "analyze_code_snippet", inputSchema: { properties: { fileContent: {} } } }],
    callTool: async () => ({ structuredContent: { issues: [{ message: "bug" }] } })
  } as unknown as McpClient;
  const run = await nightShift({ repo: fixtureRepo(), request: "add", ask: scripted(["a + b"]).ask, sonar });
  assert.equal(run.verified, false);
  assert.equal(run.attempts[0].sonar.status, "failed");
});
