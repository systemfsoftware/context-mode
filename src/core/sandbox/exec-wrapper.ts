import { EXEC_WRAPPER_ENV, REQUIRE_EXEC_WRAPPER_ENV } from "../contracts/constants.ts";
import { CtxError } from "../contracts/errors.ts";

const SHAPE_FIX = "set it to a JSON array of non-empty strings, such as [\"/path/to/launcher\", \"--\"]";
const REQUIRED_FIX = "start this server through the launcher that sets it";

function invalid(action: string): CtxError {
  return new CtxError("INVALID_ARGS", { field: EXEC_WRAPPER_ENV, action });
}

function isWrapper(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every((part) => typeof part === "string" && part !== "");
}

export function resolveExecWrapper(env: NodeJS.ProcessEnv): readonly string[] | CtxError {
  const raw = env[EXEC_WRAPPER_ENV];
  if (raw === undefined || raw === "") {
    const required = env[REQUIRE_EXEC_WRAPPER_ENV];
    return required !== undefined && required !== "" ? invalid(REQUIRED_FIX) : [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return invalid(SHAPE_FIX);
  }
  return isWrapper(parsed) ? parsed : invalid(SHAPE_FIX);
}
