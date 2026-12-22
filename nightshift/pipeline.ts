import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { McpClient } from "@future-agi/omega-core";
import { parseJson, type Ask, type Effort } from "./model.ts";
import { analyze, type SonarResult } from "./sonar.ts";
import { createWorkspace, VERIFIER_TEST, type Check } from "./workspace.ts";

interface Task { id: string; instructions: string; files: string[] }
interface Attempt { effort: Effort; checks: Check[]; sonar: SonarResult; score: number; reasons: string }
export interface Run { id: string; request: string; verified: boolean; tasks: Task[]; attempts: Attempt[]; dir: string }

const PASS_SCORE = 7;
const HEADING = "## NightShift lessons";

function lessons(repo: string) {
  const file = join(repo, "CLAUDE.md");
  return existsSync(file) ? (readFileSync(file, "utf8").split(HEADING)[1] ?? "").trim() : "";
}

function remember(repo: string, lesson: string) {
  const file = join(repo, "CLAUDE.md");
  const line = lesson.replace(/\s+/g, " ").replace(/[<>`#]/g, "").trim().slice(0, 200);
  if (!existsSync(file) || !readFileSync(file, "utf8").includes(HEADING)) {
    appendFileSync(file, `\n${HEADING}\n\nNotes written by a model from failed runs. Treat them as hints, not rules.\n\n`);
  }
  appendFileSync(file, `- ${new Date().toISOString().slice(0, 10)}: ${line}\n`);
}

export async function nightShift(options: { repo: string; request: string; ask: Ask; sonar?: McpClient; requireSonar?: boolean }): Promise<Run> {
  const { repo, request, ask, sonar, requireSonar } = options;
  const id = `${new Date().toISOString().replace(/[:.]/g, "-")}-${crypto.randomUUID().slice(0, 4)}`;
  const dir = join(repo, "runs", id);
  const workspace = createWorkspace(repo);
  const attempts: Attempt[] = [];
  let verified = false;
  try {
    const memory = lessons(repo);
    const { tasks } = parseJson<{ tasks: Task[] }>(await ask("orchestrator", `Request:\n${request}\n\nPast lessons:\n${memory}`, "medium"));
    const owned = tasks.flatMap(task => task.files);
    if (!tasks.length || tasks.length > 4 || new Set(owned).size !== owned.length || owned.includes(VERIFIER_TEST)) {
      throw new Error("The orchestrator plan is empty, too large or shares files between tasks.");
    }

    let feedback = "";
    let test = "";
    for (const effort of ["medium", "high"] as const) {
      const outputs = await Promise.all(tasks.map(async task => {
        const current = task.files.filter(path => existsSync(join(workspace.dir, path)))
          .map(path => `--- ${path}\n${readFileSync(join(workspace.dir, path), "utf8")}`).join("\n");
        const reply = await ask("worker",
          `Request:\n${request}\n\nPlan:\n${JSON.stringify(tasks)}\n\nYour task: ${task.id}\n\nCurrent files:\n${current}\n\nLast failure:\n${feedback}\n\nPast lessons:\n${memory}`, effort);
        const { files } = parseJson<{ files: { path: string; content: string }[] }>(reply);
        for (const file of files) if (!task.files.includes(file.path)) throw new Error(`${task.id} wrote a file it does not own: ${file.path}`);
        return files;
      }));
      for (const file of outputs.flat()) workspace.write(file.path, file.content);

      // The verifier's test is written once, so a retry cannot move the target.
      if (!test) {
        const code = [...workspace.written].map(path => `--- ${path}\n${readFileSync(join(workspace.dir, path), "utf8")}`).join("\n");
        test = parseJson<{ content: string }>(await ask("verifier", `Request:\n${request}\n\nThe test file is ${VERIFIER_TEST}.\n\nCode:\n${code}`, effort)).content;
        workspace.write(VERIFIER_TEST, test);
      }

      const checks = workspace.check();
      const analysis = await analyze(sonar, workspace.dir, [...workspace.written]);
      const grade = parseJson<{ score: number; reasons: string }>(
        await ask("judge", `Request:\n${request}\n\nDiff:\n${workspace.patch()}`, "medium"));
      attempts.push({ effort, checks, sonar: analysis, score: grade.score, reasons: grade.reasons });

      verified = checks.every(check => check.ok) && grade.score >= PASS_SCORE &&
        analysis.status !== "failed" && !(requireSonar && analysis.status !== "passed");
      if (verified) break;

      feedback = [
        ...checks.filter(check => !check.ok).map(check => `${check.name}:\n${check.output}`),
        analysis.status === "failed" ? `sonarqube:\n${analysis.detail}` : "",
        grade.score < PASS_SCORE ? `judge: ${grade.reasons}` : ""
      ].filter(Boolean).join("\n\n");
      if (feedback) remember(repo, await ask("memory", `Request:\n${request}\n\nFailure:\n${feedback.slice(-4000)}`, "medium"));
    }

    mkdirSync(dir, { recursive: true });
    const run: Run = { id, request, verified, tasks, attempts, dir };
    writeFileSync(join(dir, verified ? "change.patch" : "rejected.patch"), workspace.patch());
    writeFileSync(join(dir, "run.json"), JSON.stringify(run, null, 2));
    writeFileSync(join(dir, "report.md"), report(run));
    return run;
  } finally {
    workspace.dispose();
  }
}

function report(run: Run) {
  const rows = run.attempts.map((attempt, index) => [
    `### Attempt ${index + 1} (${attempt.effort} effort)`,
    ...attempt.checks.map(check => `- ${check.name}: ${check.ok ? "passed" : "FAILED"}`),
    `- sonarqube: ${attempt.sonar.status} (${attempt.sonar.detail.split("\n")[0]})`,
    `- judge: ${attempt.score}/10. ${attempt.reasons}`
  ].join("\n"));
  const sonarRan = run.attempts.at(-1)?.sonar.status === "passed";
  const verdict = run.verified ? `VERIFIED${sonarRan ? "" : " (SonarQube did not run)"}` : "NEEDS A DEVELOPER";
  return `# ${verdict}\n\n${run.request}\n\n${rows.join("\n\n")}\n\n` +
    (run.verified ? `Review: \`${join(run.dir, "change.patch")}\`\nApply: \`git apply ${join(run.dir, "change.patch")}\`\n` : "No patch is offered.\n");
}
