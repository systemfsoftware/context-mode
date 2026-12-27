// Preflight for the native Blood hook binary: supported platform, then a real spawn of the binary.
// Setup and ctx_doctor call this before reading or changing any host config.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { HOOK_BINARY_FILE } from "../contracts/constants.ts";

export const BLOOD_PLATFORMS: readonly string[] = Object.freeze(["linux-x64", "darwin-arm64"]);
const PREFLIGHT_AGENT = "__context_mode_preflight__";

/** True only for a platform with a released Blood native target. */
export function bloodPlatformSupported(platform: NodeJS.Platform | string = process.platform, arch: string = process.arch): boolean {
  return BLOOD_PLATFORMS.includes(`${platform}-${arch}`);
}

/** One plain sentence when the binary cannot run here, null when it runs. */
export function bloodPreflightError(pkgDir: string, platform: NodeJS.Platform | string = process.platform, arch: string = process.arch): string | null {
  if (!bloodPlatformSupported(platform, arch)) {
    return `Context Mode supports the native hook binary only on linux-x64 and darwin-arm64; ${platform}-${arch} is not supported, so nothing was changed.`;
  }
  const binary = path.join(pkgDir, HOOK_BINARY_FILE);
  let result: ReturnType<typeof spawnSync>;
  try {
    result = spawnSync(binary, ["--agent", PREFLIGHT_AGENT], {
      input: "",
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
    });
  } catch {
    return `The native hook binary ${binary} cannot run on this machine, so nothing was changed.`;
  }
  const err = result.error as NodeJS.ErrnoException | undefined;
  if (err !== undefined || result.status !== 0) {
    return `The native hook binary ${binary} cannot run on this machine, so nothing was changed.`;
  }
  return null;
}
