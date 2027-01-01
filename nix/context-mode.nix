{ lib, stdenv, nodejs_24, pnpm_12, fetchPnpmDeps, pnpmConfigHook, jq, clang, lld, blood, sqliteAmalgamation, src, rev }:
let
  version = (lib.importJSON ../package.json).version;
  pluginDir = "plugins/context-mode/${version}";
in
stdenv.mkDerivation (finalAttrs: {
  pname = "context-mode";
  inherit version src;

  # When pnpm-lock.yaml changes, set this to the hash the failed build prints.
  pnpmDeps = fetchPnpmDeps {
    inherit (finalAttrs) pname version src;
    pnpm = pnpm_12;
    fetcherVersion = 4;
    hash = "sha256-N5bSDdkkyta132meXIywOrC76enBzsWB6DB0TbP6/lA=";
  };

  nativeBuildInputs = [ nodejs_24 pnpm_12 pnpmConfigHook jq blood clang lld ];

  # The same link settings as the dev shell in flake.nix: the binary keeps the portable interpreter and no Nix rpath.
  env = {
    SQLITE_AMALGAMATION = "${sqliteAmalgamation}";
    BLOOD_CC = "${clang}/bin/clang";
    NIX_DYNAMIC_LINKER_x86_64_unknown_linux_gnu = "/lib64/ld-linux-x86-64.so.2";
    NIX_NO_SELF_RPATH = "1";
  };

  buildPhase = ''
    runHook preBuild
    export HOME="$TMPDIR"
    export NIX_LDFLAGS="''${NIX_LDFLAGS:-} -z nopack-relative-relocs"
    node build/build.mjs --out release-out ${lib.optionalString (rev != null) "--sha ${rev}"} --version ${version}
    runHook postBuild
  '';

  # A directory marketplace, so a Claude Code settings file can name the store path directly.
  installPhase = ''
    runHook preInstall
    plugin="$out/${pluginDir}"
    mkdir -p "$plugin" "$out/.claude-plugin"
    cp -r release-out/. "$plugin/"
    jq '.plugins[0].source = "./${pluginDir}"' \
      release-out/.claude-plugin/marketplace.json > "$out/.claude-plugin/marketplace.json"
    runHook postInstall
  '';

  dontFixup = true;

  meta = {
    description = "context-mode ${version}: the native hook and MCP server, as a directory marketplace";
    platforms = [ "x86_64-linux" "aarch64-darwin" ];
  };
})
