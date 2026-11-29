// D-DU-DENY-1: the Read (or one-file shell dump) deny over OUTPUT_CAP, impl/08 §6.1 step 6.
// One line from src/prompt/hooks/read-deny.md (inlined by build/build.mjs, lint-covered by build/prompt-lint.mjs):
// the exact ctx_execute call for this file. A ranged Read stays allowed (decide.ts); the text no longer lists it.
import { READ_DENY_RANGE_TEMPLATE, READ_DENY_TEMPLATE } from "../../prompt/_generated.ts";
import { DEFAULT_READ_TOOL, OUTPUT_CAP, prefixToolNames } from "../contracts/constants.ts";
import { ERROR_TEXT, renderErrorLine } from "../contracts/errors.ts";
import type { AdapterRow } from "../contracts/types.ts";

export { READ_DENY_RANGE_TEMPLATE, READ_DENY_TEMPLATE };
const SIZE = "{size}";
const PATH = "{path}";

/** Size first, path last: the path is never re-scanned for a placeholder. */
/** D-HL-NAMES-1: tool names take the host prefix before the path goes in, so the path is never rewritten. */
export function READ_DENY_MESSAGE(path: string, size: number | string, prefix = ""): string {
  return prefixToolNames(READ_DENY_TEMPLATE, prefix).split(SIZE).join(String(size)).split(PATH).join(path);
}

/** D-R48-DENY-ROUTE-1 (#1326): a file ctx_execute(file=) cannot open (outside the project) gets the route that works
 *  for it: the host's own ranged read, or a bounded sed range, both of which the hooks always allow. */
export function READ_DENY_RANGE_MESSAGE(path: string, size: number | string): string {
  return READ_DENY_RANGE_TEMPLATE.split(SIZE).join(String(size)).split(PATH).join(path);
}

// D-OUTSIDE-ROUTE-1: prefixToolNames lands on the template before the path goes in (D-HL-NAMES-1).
export function OUTSIDE_ROOT_MESSAGE(p: string, root: string, read: string, prefix = ""): string {
  let line = prefixToolNames(ERROR_TEXT.OUTSIDE_ROOT, prefix);
  line = line.split("<read>").join(read).split("<root>").join(root).split("<cap>").join(String(OUTPUT_CAP)).split("<p>").join(p);
  return renderErrorLine("OUTSIDE_ROOT", line);
}

/** D-OUTSIDE-ROUTE-1 */
export function hostReadTool(row: AdapterRow): string {
  return row.nativeTools.read === undefined || row.nativeTools.read.length === 0 ? DEFAULT_READ_TOOL : row.nativeTools.read[0];
}
