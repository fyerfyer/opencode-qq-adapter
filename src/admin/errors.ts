import { ConfigEditError } from "../config/editor.js";
import { EnvEditError } from "../config/env-editor.js";
import { AgentFileError } from "../opencode/agents/agent-file-adapter.js";
import { OpenCodeReloadBusyError } from "../opencode/errors.js";
import { OpenCodeResourceError } from "../opencode/resources/errors.js";

export class AdminError extends Error {
  readonly status: 400 | 401 | 403 | 404 | 409 | 410 | 413 | 415 | 500 | 503;
  readonly code: string;
  readonly details: string[];

  constructor(status: AdminError["status"], code: string, message: string, details: string[] = []) {
    super(message);
    this.name = "AdminError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

type AdminStatus = AdminError["status"];

export interface AdminHttpError {
  status: AdminStatus;
  code: string;
  message: string;
  details?: string[];
}

const CONFIG_ERROR_STATUS: Record<string, AdminStatus> = {
  config_unreadable: 404,
  config_conflict: 409,
  config_not_writable: 409,
  config_write_failed: 500,
  yaml: 400,
  env: 400,
  schema: 400,
  semantic: 400,
  read: 400,
  mutation_failed: 400,
  invalid_config: 400,
};

const ENV_ERROR_STATUS: Record<string, AdminStatus> = {
  env_invalid_key: 400,
  env_conflict: 409,
  env_read_failed: 500,
  env_invalid_value: 400,
  env_write_failed: 500,
};

const AGENT_FILE_ERROR_STATUS: Record<string, AdminStatus> = {
  prompt_not_found: 404,
  read_failed: 500,
  prompt_too_large: 400,
  prompt_managed: 409,
  invalid_prompt_name: 400,
  invalid_backup_name: 400,
  backup_not_found: 404,
  write_failed: 500,
  delete_failed: 500,
};

const OPENCODE_RESOURCE_ERROR_STATUS: Record<string, AdminStatus> = {
  config_conflict: 409,
  mcp_not_found: 404,
  invalid_request: 400,
  skill_exists: 409,
  skill_not_found: 404,
  skills_read_failed: 500,
  opencode_config_invalid: 400,
  opencode_config_read_failed: 500,
  opencode_config_write_invalid: 500,
  opencode_resource_write_failed: 500,
  invalid_mcp_name: 400,
  mcp_secret_not_env: 400,
  invalid_skill_source: 400,
  invalid_skill_id: 400,
  skill_too_large: 400,
  skill_invalid: 400,
};

/**
 * Translate admin and adapter/config/OpenCode typed errors into the HTTP error
 * contract. Returns null for unknown errors so callers can log them generically.
 */
export function mapAdminError(error: unknown): AdminHttpError | null {
  if (error instanceof AdminError) {
    return {
      status: error.status,
      code: error.code,
      message: error.message,
      details: error.details,
    };
  }
  if (error instanceof ConfigEditError) {
    return {
      status: statusFor(CONFIG_ERROR_STATUS, error.code),
      code: error.code,
      message: error.message,
      details: error.details,
    };
  }
  if (error instanceof EnvEditError) {
    return {
      status: statusFor(ENV_ERROR_STATUS, error.code),
      code: error.code,
      message: error.message,
      details: error.details,
    };
  }
  if (error instanceof AgentFileError) {
    return {
      status: statusFor(AGENT_FILE_ERROR_STATUS, error.code),
      code: error.code,
      message: error.message,
    };
  }
  if (error instanceof OpenCodeResourceError) {
    return {
      status: statusFor(OPENCODE_RESOURCE_ERROR_STATUS, error.code),
      code: error.code,
      message: error.message,
      details: error.details,
    };
  }
  if (error instanceof OpenCodeReloadBusyError) {
    return {
      status: 409,
      code: error.code,
      message: error.message,
      details: [],
    };
  }
  return null;
}

function statusFor(map: Record<string, AdminStatus>, code: string): AdminStatus {
  return map[code] ?? 500;
}
