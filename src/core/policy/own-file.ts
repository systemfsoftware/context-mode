// D-R48-OWN-FILE-1 (#1326): is this Read target one of the agent's own instruction or skill files?
// Skill references, rule files and CLAUDE.md sit in the agent's own config dir (Claude Code: ~/.claude or
// $CLAUDE_CONFIG_DIR, plugin skills under plugins/cache) or in the shared ~/.agents/skills dir. They are
// instructions: the agent needs the whole text, so the Read deny and the PostToolUse replace let them through.
// Only Markdown files count; transcripts (.jsonl) and other data in the same dirs keep the normal rules.
import { extname, join, resolve, sep } from "node:path";
import type { AgentId } from "../contracts/agents.ts";
import { AGENT_FILE_EXT, AGENT_HOME_DIR, SHARED_SKILLS_DIR, SKILL_NAME_DIR_AND_FILE } from "../contracts/constants.ts";
import {
  claudeDirOf, codexDirOf, copilotDirOf, geminiDirOf, homeDirOf, kiroDirOf, opencodeDirOf, piAgentDirOf, vscodeUserDirOf,
} from "../project/config-dir.ts";
import { hasParentStep, isInsideAny, isLexicallyInsideAny } from "../project/contain.ts";

/** The dirs this agent reads its own instruction and skill files from, plus the shared skill dir. */
export function ownDirsOf(agent: AgentId, env: NodeJS.ProcessEnv): string[] {
  const home = homeDirOf(env);
  if (home === null) return [];
  const shared = join(home, ...SHARED_SKILLS_DIR);
  const own = agent === "claude-code" ? [claudeDirOf(env, home)]
    : agent === "codex" ? [codexDirOf(env, home)]
    : agent === "gemini" ? [geminiDirOf(env, home)]
    : agent === "copilot-cli" ? [copilotDirOf(env, home)]
    : agent === "kiro" ? [kiroDirOf(env, home)]
    : agent === "opencode" ? [opencodeDirOf(env, home)]
    : agent === "pi" ? [piAgentDirOf(env, home)]
    : agent === "vscode" ? [join(home, ...AGENT_HOME_DIR.vscode), vscodeUserDirOf(env, home)]
    : [join(home, ...AGENT_HOME_DIR[agent])];
  return [...own, shared];
}

// D-OWN-SKILL-ROOT-1: Claude Code also loads skills from `--add-dir <d>/.claude/skills/<name>/` and
// `--plugin-dir <p>/skills/<name>/`. No hook field or env carries those roots, so they are recognised by the `skills`
// component their layout requires, on the resolved path of a path with no ".." step. The same layouts also match a
// project's own `.claude/skills/` and a plugin's own checkout. Details in DEVIATIONS.md.
const SKILLS_SEGMENT = "skills";
// The hook's module load set excludes fs/promises (PRD-v2 section 10), so fs comes the way contain.ts takes it.
const { existsSync } = process.getBuiltinModule("node:fs") as typeof import("node:fs");
const PLUGIN_MANIFEST = join(".claude-plugin", "plugin.json");

/** A `skills/<name>/...` path in a layout Claude Code loads skills from: `<d>/.claude/skills/` (an `--add-dir`
 *  root, or a project's own skills dir), or `<p>/skills/` where `<p>` holds `.claude-plugin/plugin.json` (a
 *  `--plugin-dir` root, or a plugin's own checkout). A `skills` dir with neither keeps the normal rules. */
function isFlagSkillFile(abs: string): boolean {
  const parts = abs.split(sep);
  for (let at = 1; at < parts.length - SKILL_NAME_DIR_AND_FILE; at++) {
    if (parts[at] !== SKILLS_SEGMENT) continue;
    if (parts[at - 1] === ".claude") return true;
    if (existsSync(join(parts.slice(0, at).join(sep) || sep, PLUGIN_MANIFEST))) return true;
  }
  return false;
}

/** True when `p` (the path as the tool gave it, relative to `cwd`) is a Markdown file inside one of this agent's own
 *  dirs, by realpath components or, for a link the user made under the dir (D-R54-OWN-FILE-LINK-1, #1345:
 *  ~/.claude/skills/<s> -> ~/dotfiles/...), by the path as written. The ".." check runs on `p` before path.resolve:
 *  resolve folds "link/.." to the link's dir, but the OS reads the parent of the link target. */
export function isOwnFile(agent: AgentId, cwd: string, p: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (extname(p).toLowerCase() !== AGENT_FILE_EXT) return false;
  const abs = resolve(cwd, p);
  // The ".." check guards this branch too: resolve folds "skills/<link>/../x" into the skills dir, but the OS reads
  // beside the link target.
  if (agent === "claude-code" && !hasParentStep(cwd, p) && isFlagSkillFile(abs)) return true;
  const dirs = ownDirsOf(agent, env);
  return (!hasParentStep(cwd, p) && isLexicallyInsideAny(dirs, abs)) || isInsideAny(dirs, abs);
}
