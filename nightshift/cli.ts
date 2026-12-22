import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cliAsk } from "./model.ts";
import { nightShift } from "./pipeline.ts";
import { sonarClient } from "./sonar.ts";

const repo = join(import.meta.dirname, "..");
const [command, ...rest] = process.argv.slice(2);

if (command === "run" && rest.length) {
  const sonar = sonarClient();
  try {
    const run = await nightShift({ repo, request: rest.join(" "), ask: cliAsk(process.env.NIGHTSHIFT_CLI === "tirion" ? "tirion" : "claude"), sonar, requireSonar: process.env.REQUIRE_SONAR === "1" });
    console.log(readFileSync(join(run.dir, "report.md"), "utf8"));
    process.exitCode = run.verified ? 0 : 1;
  } catch (error) {
    console.error(`Run stopped: ${(error as Error).message.split("\n")[0].slice(0, 300)}`);
    process.exitCode = 1;
  } finally {
    await (sonar as { close?: () => Promise<void> } | undefined)?.close?.();
  }
} else if (command === "review") {
  const runs = join(repo, "runs");
  const verified = existsSync(runs) ? readdirSync(runs).filter(id => existsSync(join(runs, id, "change.patch"))).sort() : [];
  if (!verified.length) console.log("No verified runs.");
  for (const id of verified) console.log(readFileSync(join(runs, id, "report.md"), "utf8"));
} else {
  console.error('usage: npm run night -- "what to build"  |  npm run review');
  process.exitCode = 1;
}
