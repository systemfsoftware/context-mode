// Blood 0.0.24 release build for the hook binary.
// The compiler comes from the Nix dev shell (`nix develop`); no package is patched or forked.
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BLOOD_VERSION = "0.0.24";
const MAX_GLIBC = [2, 34, 0];
const SUPPORTED = new Set(["linux-x64", "darwin-arm64"]);

export function bloodTarget(platform = process.platform, arch = process.arch) {
  const target = `${platform}-${arch}`;
  return SUPPORTED.has(target) ? target : null;
}

export function unsupportedBloodMessage(platform = process.platform, arch = process.arch) {
  return `the Blood hook binary is not supported on ${platform}-${arch} (supported: linux-x64, darwin-arm64)`;
}

export function bloodPlatformWarning(platform = process.platform, arch = process.arch) {
  return platform === "darwin" && arch === "arm64"
    ? "warning: the Blood hook binary is unproven on macOS arm64"
    : null;
}

export function assertBloodPlatform(platform = process.platform, arch = process.arch) {
  const target = bloodTarget(platform, arch);
  if (target === null) throw new Error(unsupportedBloodMessage(platform, arch));
  return target;
}

function bloodFromPath(env = process.env) {
  const checked = spawnSync("blood", ["--version"], { encoding: "utf8", env });
  if (checked.error) {
    if (checked.error.code === "ENOENT") {
      throw new Error("blood was not found on PATH; run the build inside `nix develop`");
    }
    throw new Error(`Blood ${BLOOD_VERSION} version check failed: ${checked.error.message}`);
  }
  const first = (checked.stdout || "").trim().split("\n")[0] ?? "";
  const version = /^blood\s+(\S+)/.exec(first)?.[1];
  if (checked.status !== 0 || version !== BLOOD_VERSION) {
    const got = first || (checked.stderr || "").trim().split("\n").pop() || `exit ${checked.status}`;
    throw new Error(`blood on PATH is "${got}", expected ${BLOOD_VERSION}; run the build inside \`nix develop\``);
  }
  return "blood";
}

function glibcAbove(v, limit) {
  for (let i = 0; i < 3; i++) {
    if (v[i] !== limit[i]) return v[i] > limit[i];
  }
  return false;
}

function glibcSortCompare(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

function assertPortableLinuxBinary(outFile) {
  const text = readFileSync(outFile).toString("latin1");
  const found = [];
  if (text.includes("/nix/store")) found.push("contains /nix/store");
  let highest = null;
  for (const match of text.matchAll(/GLIBC_(\d+)\.(\d+)(?:\.(\d+))?/g)) {
    const version = [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
    if (!glibcAbove(version, MAX_GLIBC)) continue;
    if (highest === null || glibcSortCompare(version, highest.version) > 0) {
      highest = { version, label: match[0] };
    }
  }
  if (highest !== null) found.push(`needs ${highest.label} (newer than 2.34)`);
  if (found.length > 0) {
    throw new Error(`Blood hook binary ${found.join(" and ")}; release binaries must run without Nix on glibc 2.34 or older`);
  }
}

export async function buildHookBinary(outDir, options = {}) {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  assertBloodPlatform(platform, arch);
  const env = { ...process.env, ...options.env };
  const toolchain = bloodFromPath(env);
  const bloodDir = path.join(REPO_ROOT, "blood");
  mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, "hook");
  const r = spawnSync(toolchain, ["build", "context_mode_hook.main", "--release", "-o", outFile], {
    cwd: bloodDir,
    encoding: "utf8",
    env,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error) throw new Error(`Blood hook build failed: ${r.error.message}`);
  if (r.status !== 0) {
    const text = `${r.stderr ?? ""}\n${r.stdout ?? ""}`.trim().split("\n").filter(Boolean);
    throw new Error(`Blood hook build failed${text.length ? ": " + text[text.length - 1] : ""}`);
  }
  if (!existsSync(outFile)) throw new Error(`Blood hook build wrote no binary at ${outFile}`);
  chmodSync(outFile, 0o755);
  if (platform === "linux") assertPortableLinuxBinary(outFile);
  return outFile;
}
