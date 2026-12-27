// Pinned Blood 0.0.24 toolchain fetch + release build for the hook binary.
// The toolchain archive is downloaded once into build/.toolchain, verified by SHA-256 before
// extraction, and reused only while that digest still matches. No package is patched or forked.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BLOOD_VERSION = "0.0.24";
const CACHE_ROOT = path.join(REPO_ROOT, "build", ".toolchain");
const RELEASE_BASE = `https://github.com/anomalyco/blood/releases/download/v${BLOOD_VERSION}`;
const DOWNLOAD_TIMEOUT_MS = 300000;
const SUPPORTED = Object.freeze({
  "linux-x64": Object.freeze({
    archive: `blood-${BLOOD_VERSION}-linux-x86_64.tar.gz`,
    sha256: "e17a873659d8efbc8b772a50fdfda5d4caa34918f03d69b7bbc519028aceda94",
  }),
  "darwin-arm64": Object.freeze({
    archive: `blood-${BLOOD_VERSION}-macos-arm64.tar.gz`,
    sha256: "092cfc0b1a1b47b59e237d0ccf419a0c39ccc57e2f88b348fea947490574fac7",
  }),
});

export function bloodTarget(platform = process.platform, arch = process.arch) {
  return SUPPORTED[`${platform}-${arch}`] ?? null;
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

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function toolchainDir(targetKey) {
  return path.join(CACHE_ROOT, `blood-${BLOOD_VERSION}-${targetKey}`);
}

function cachedToolchain(targetKey, target) {
  const dir = toolchainDir(targetKey);
  const stamp = path.join(dir, ".sha256");
  const binary = path.join(dir, "blood");
  const sysroot = path.join(dir, "std-store", "sysroot.k2");
  try {
    if (readFileSync(stamp, "utf8").trim() !== target.sha256 || !existsSync(sysroot)) return false;
    const info = statSync(binary);
    return info.isFile() && (info.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

async function download(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`fetch ${url} failed: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

export async function ensureBloodToolchain(platform = process.platform, arch = process.arch) {
  const target = assertBloodPlatform(platform, arch);
  const key = `${platform}-${arch}`;
  if (cachedToolchain(key, target)) {
    return path.join(toolchainDir(key), "blood");
  }
  mkdirSync(CACHE_ROOT, { recursive: true });
  const work = mkdtempSync(path.join(CACHE_ROOT, `fetch-${key}-`));
  const archivePath = path.join(work, target.archive);
  const extractDir = path.join(work, "extract");
  try {
    let bytes;
    try {
      bytes = await download(`${RELEASE_BASE}/${target.archive}`);
    } catch (err) {
      throw new Error(`Blood ${BLOOD_VERSION} download failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    const got = sha256(bytes);
    if (got !== target.sha256) {
      throw new Error(`Blood ${BLOOD_VERSION} ${target.archive} SHA-256 mismatch: expected ${target.sha256}, got ${got}`);
    }
    writeFileSync(archivePath, bytes);
    mkdirSync(extractDir, { recursive: true });
    try {
      execFileSync("tar", ["-xzf", archivePath, "-C", extractDir], { stdio: ["ignore", "ignore", "pipe"] });
    } catch (err) {
      throw new Error(`Blood ${BLOOD_VERSION} archive extract failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    const binary = path.join(extractDir, "blood");
    const sysroot = path.join(extractDir, "std-store", "sysroot.k2");
    if (!existsSync(binary) || !existsSync(sysroot)) {
      throw new Error(`Blood ${BLOOD_VERSION} archive is missing blood or std-store/sysroot.k2`);
    }
    chmodSync(binary, 0o755);
    writeFileSync(path.join(extractDir, ".sha256"), target.sha256 + "\n");
    const dest = toolchainDir(key);
    rmSync(dest, { recursive: true, force: true });
    renameSync(extractDir, dest);
    return path.join(dest, "blood");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export async function buildHookBinary(outDir, options = {}) {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  assertBloodPlatform(platform, arch);
  const toolchain = await ensureBloodToolchain(platform, arch);
  const bloodDir = path.join(REPO_ROOT, "blood");
  mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, "hook");
  const r = spawnSync(toolchain, ["build", "context_mode_hook.main", "--release", "-o", outFile], {
    cwd: bloodDir,
    encoding: "utf8",
    env: { ...process.env, ...options.env },
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error) throw new Error(`Blood hook build failed: ${r.error.message}`);
  if (r.status !== 0) {
    const text = `${r.stderr ?? ""}\n${r.stdout ?? ""}`.trim().split("\n").filter(Boolean);
    throw new Error(`Blood hook build failed${text.length ? ": " + text[text.length - 1] : ""}`);
  }
  if (!existsSync(outFile)) throw new Error(`Blood hook build wrote no binary at ${outFile}`);
  chmodSync(outFile, 0o755);
  return outFile;
}
