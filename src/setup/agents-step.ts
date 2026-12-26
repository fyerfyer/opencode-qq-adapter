import {
  installCustomAgent,
  installQqCodeAgent,
  listAgentFiles,
  QQ_CODE_AGENT_ID,
  validateCustomAgentId,
} from "./agent.js";
import { SetupError } from "./errors.js";
import type { Prompt } from "./prompt.js";
import type { SetupProject } from "./template.js";
import type { SetupOptions } from "./types.js";

const PROJECT_AGENT_PATTERN = /^[A-Za-z0-9._/-]+$/;

function validateProjectAgentId(value: string, label: string): string {
  const id = value.trim();
  if (!PROJECT_AGENT_PATTERN.test(id)) {
    throw new SetupError(
      "invalid",
      `Invalid OpenCode agent ID for ${label}: '${value}'. Use letters, numbers, dot, dash, underscore or slash.`,
    );
  }
  return id;
}

export async function resolveProjectAgents(options: {
  prompt: Prompt | null;
  projects: SetupProject[];
  options: SetupOptions;
  globalAgent: string | null;
  openCodeConfigDir: string;
  force: boolean;
  output: (line: string) => void;
}): Promise<{ projects: SetupProject[]; warnings: string[] }> {
  const warnings: string[] = [];
  const projects: SetupProject[] = [];
  for (const project of options.projects) {
    let agent = project.agent;
    if (agent === undefined) {
      if (options.prompt !== null) {
        const resolved = await promptProjectAgent({
          prompt: options.prompt,
          project,
          globalAgent: options.globalAgent,
          openCodeConfigDir: options.openCodeConfigDir,
          force: options.force,
          output: options.output,
        });
        agent = resolved.agent;
        warnings.push(...resolved.warnings);
      } else if (
        options.options.projectAgents !== undefined &&
        Object.hasOwn(options.options.projectAgents, project.id)
      ) {
        const configured = options.options.projectAgents[project.id] ?? "";
        agent =
          configured === "default"
            ? null
            : validateProjectAgentId(configured, `projects.${project.id}.agent`);
      } else {
        agent = null;
      }
    }
    const finalAgent =
      agent === null || agent === undefined
        ? null
        : validateProjectAgentId(agent, `projects.${project.id}.agent`);
    options.output(
      `      Project ${project.id} agent: ${
        finalAgent ?? `inherit (${options.globalAgent ?? "OpenCode default"})`
      }`,
    );
    projects.push({ ...project, agent: finalAgent });
  }
  return { projects, warnings };
}

async function promptProjectAgent(options: {
  prompt: Prompt;
  project: SetupProject;
  globalAgent: string | null;
  openCodeConfigDir: string;
  force: boolean;
  output: (line: string) => void;
}): Promise<{ agent: string | null; warnings: string[] }> {
  const inheritLabel = `Inherit global agent (${options.globalAgent ?? "OpenCode default"})`;
  const choice = await options.prompt.select(
    `Agent for project '${options.project.id}':`,
    [
      { value: "inherit", label: inheritLabel },
      { value: "existing", label: "Use an existing agent" },
      { value: "create", label: "Create a new agent" },
    ],
    0,
  );
  if (choice === "inherit") return { agent: null, warnings: [] };
  if (choice !== "create" && choice !== "existing") {
    throw new SetupError(
      "invalid",
      `Unsupported project agent choice for '${options.project.id}': ${String(choice)}`,
    );
  }
  if (choice === "existing") {
    const existing = listAgentFiles(options.openCodeConfigDir);
    const id =
      existing.length > 0
        ? await options.prompt.select(
            `Existing agent for project '${options.project.id}':`,
            existing.map((value) => ({ value, label: value })),
            0,
          )
        : await options.prompt.ask(
            `Agent ID for project '${options.project.id}'`,
            options.globalAgent ?? "build",
          );
    return {
      agent: validateProjectAgentId(id, `projects.${options.project.id}.agent`),
      warnings: [],
    };
  }
  const rawId = await options.prompt.ask(
    `New agent ID for project '${options.project.id}'`,
    `${options.project.id}-agent`,
  );
  const id = validateCustomAgentId(rawId);
  const installed = installCustomAgent(options.openCodeConfigDir, id, { force: options.force });
  options.output(`      Created/updated ${installed.path}`);
  return { agent: id, warnings: installed.warnings };
}

interface ResolvedAgent {
  id: string | null;
  path: string | null;
  warnings: string[];
}

export async function resolveAgent(
  prompt: Prompt | null,
  options: SetupOptions,
  openCodeConfigDir: string,
  output: (line: string) => void,
): Promise<ResolvedAgent> {
  let choice = options.agent;

  if (choice === undefined) {
    if (prompt === null) {
      choice = QQ_CODE_AGENT_ID;
    } else {
      choice = await prompt.select(
        "OpenCode agent:",
        [
          {
            value: "create",
            label: "Create/update the dedicated qq-code agent (recommended)",
          },
          { value: "existing", label: "Use an existing OpenCode agent" },
          { value: "default", label: "Use OpenCode's default agent" },
        ],
        0,
      );
    }
  }

  if (choice === "default" || choice === "none") {
    return { id: null, path: null, warnings: [] };
  }

  if (choice === "create" || choice === QQ_CODE_AGENT_ID) {
    const installed = installQqCodeAgent(openCodeConfigDir);
    output(`      Created/updated ${installed.path}`);
    return { id: QQ_CODE_AGENT_ID, path: installed.path, warnings: installed.warnings };
  }

  if (prompt !== null && choice === "existing") {
    choice = await prompt.ask("Agent ID", "build");
  }
  const id = (choice ?? "").trim();
  if (!/^[A-Za-z0-9._/-]+$/.test(id)) {
    throw new SetupError(
      "invalid",
      `Invalid OpenCode agent ID: '${id}'. Use letters, numbers, dot, dash, underscore or slash.`,
    );
  }
  return { id, path: null, warnings: [] };
}
