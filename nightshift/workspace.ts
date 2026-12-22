import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";

export const VERIFIER_TEST = "src/nightshift.e2e.test.ts";
const WRITABLE = /^src\/(?:[\w-]+\/)*[\w.-]+\.(?:ts|json|md)$/;

export interface Check { name: string; ok: boolean; output: string }

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });

export function createWorkspace(repo: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "nightshift-wt-")));
  const dir = join(root, "repo");
  git(repo, "worktree", "add", "--detach", dir, "HEAD");
  const modules = realpathSync(join(repo, "node_modules"));
  symlinkSync(modules, join(dir, "node_modules"));
  const written = new Set<string>();

  function write(path: string, content: string) {
    if (!WRITABLE.test(path) || path.includes("..")) throw new Error(`Agent may not write ${path}`);
    const target = resolve(dir, path);
    // Tests already in the repo stay fixed, so an agent cannot weaken them to pass.
    if (!written.has(path) && existsSync(target) && /\.test\.ts$/.test(path)) throw new Error(`Agent may not edit existing test ${path}`);
    mkdirSync(dirname(target), { recursive: true });
    if (!(realpathSync(dirname(target)) + sep).startsWith(dir + sep)) throw new Error(`Path leaves the workspace: ${path}`);
    writeFileSync(target, content);
    written.add(path);
  }

  function run(name: string, args: string[]): Check {
    const result = spawnSync(process.execPath, args, { cwd: dir, encoding: "utf8", timeout: 120_000, env: { PATH: process.env.PATH } });
    return { name, ok: result.status === 0, output: `${result.stdout}${result.stderr}`.slice(-4000) };
  }

  function check(): Check[] {
    const files = [...written].filter(path => path.endsWith(".ts"));
    writeFileSync(join(dir, "tsconfig.nightshift.json"), JSON.stringify({
      compilerOptions: {
        target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", strict: true, skipLibCheck: true,
        noEmit: true, allowImportingTsExtensions: true, erasableSyntaxOnly: true, types: ["node"]
      },
      files
    }));
    const typecheck = run("typecheck", [join(modules, "typescript/bin/tsc"), "-p", "tsconfig.nightshift.json"]);
    const tests = run("tests", [
      "--permission", `--allow-fs-read=${dir}`, `--allow-fs-read=${modules}`,
      "--test", "--test-isolation=none", "--test-reporter=spec", ...files.filter(path => path.endsWith(".test.ts"))
    ]);
    // A process.exit(0) in agent code would otherwise look like a pass.
    tests.ok &&= /^ℹ tests [1-9]/m.test(tests.output) && /^ℹ fail 0$/m.test(tests.output);
    return [typecheck, tests];
  }

  function patch() {
    git(dir, "add", "--", ...written);
    return git(dir, "diff", "--cached", "--binary");
  }

  return { dir, written, write, check, patch, dispose: () => git(repo, "worktree", "remove", "--force", dir) };
}
