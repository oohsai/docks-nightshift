import { readFileSync } from "node:fs";
import { join } from "node:path";
import { McpStdioClient, type JsonObject, type McpClient } from "@future-agi/omega-core";

export interface SonarResult { status: "passed" | "failed" | "not-run"; detail: string }

export function sonarClient(env = process.env): McpClient | undefined {
  const { SONAR_TOKEN, SONAR_ORGANIZATION, SONAR_PROJECT_KEY, HOME } = env;
  if (!SONAR_TOKEN || !SONAR_ORGANIZATION || !SONAR_PROJECT_KEY) return undefined;
  const childEnv: Record<string, string> = {
    SONARQUBE_TOKEN: SONAR_TOKEN,
    SONARQUBE_ORG: SONAR_ORGANIZATION,
    SONARQUBE_PROJECT_KEY: SONAR_PROJECT_KEY,
    SONARQUBE_READ_ONLY: "true",
    // Analyzes the candidate files without uploading a scan over the main branch results.
    SONARQUBE_FORCE_LOCAL_ANALYSIS: "true"
  };
  return new McpStdioClient({
    command: "docker",
    args: ["run", "-i", "--rm", "--init", ...Object.keys(childEnv).flatMap(name => ["-e", name]), "sonarsource/sonarqube-mcp"],
    env: { ...childEnv, ...(HOME ? { HOME } : {}) }
  });
}

function issuesOf(result: { structuredContent?: unknown; content?: unknown[] }): unknown[] | undefined {
  const candidates = [result.structuredContent, ...(result.content ?? []).map(part => {
    try { return JSON.parse((part as { text: string }).text); } catch { return undefined; }
  })];
  for (const value of candidates) {
    const issues = (value as { issues?: unknown } | undefined)?.issues;
    if (Array.isArray(issues)) return issues;
  }
  return undefined;
}

export async function analyze(client: McpClient | undefined, dir: string, files: string[]): Promise<SonarResult> {
  if (!client) return { status: "not-run", detail: "Set SONAR_TOKEN, SONAR_ORGANIZATION and SONAR_PROJECT_KEY." };
  try {
    const tool = (await client.listTools()).find(item => item.name === "analyze_code_snippet");
    if (!tool) return { status: "not-run", detail: "The MCP server has no analyze_code_snippet tool." };
    const accepted = (tool.inputSchema?.properties ?? {}) as JsonObject;
    const found: string[] = [];
    for (const path of files.filter(file => file.endsWith(".ts"))) {
      const all: JsonObject = { fileContent: readFileSync(join(dir, path), "utf8"), filePath: path, language: "typescript" };
      const args = Object.fromEntries(Object.entries(all).filter(([name]) => name in accepted)) as JsonObject;
      const result = await client.callTool(tool.name, args);
      const issues = result.isError ? undefined : issuesOf(result);
      if (!issues) return { status: "not-run", detail: `Unreadable SonarQube reply for ${path}: ${JSON.stringify(result.content).slice(0, 300)}` };
      found.push(...issues.map(issue => `${path}: ${JSON.stringify(issue).slice(0, 300)}`));
    }
    return found.length ? { status: "failed", detail: found.join("\n") } : { status: "passed", detail: "No issues." };
  } catch (error) {
    return { status: "not-run", detail: `SonarQube MCP failed: ${(error as Error).message}` };
  }
}
