{ lib, fetchurl, stdenvNoCC, autoPatchelfHook, glibc }:
let
  version = "0.0.24";
  releaseBase = "https://github.com/anomalyco/blood/releases/download/v${version}";
  sources = {
    x86_64-linux = {
      archive = "blood-${version}-linux-x86_64.tar.gz";
      hash = "sha256-4XqHNlnY77yLdypQ/f2l1MqjSRjwPWm3u8UZAorO2pQ=";
    };
    aarch64-darwin = {
      archive = "blood-${version}-macos-arm64.tar.gz";
      hash = "sha256-CSz8CxobR7WeI30Mz0GaDDnMxX4viLNI/qlHSQV0+sc=";
    };
  };
  system = stdenvNoCC.hostPlatform.system;
  source = sources.${system} or (throw "blood ${version} has no prebuilt archive for ${system} (supported: x86_64-linux, aarch64-darwin)");
in
stdenvNoCC.mkDerivation {
  pname = "blood";
  inherit version;

  src = fetchurl {
    url = "${releaseBase}/${source.archive}";
    hash = source.hash;
  };

  sourceRoot = ".";

  nativeBuildInputs = lib.optional stdenvNoCC.hostPlatform.isLinux autoPatchelfHook;
  buildInputs = lib.optional stdenvNoCC.hostPlatform.isLinux glibc;

  dontConfigure = true;
  dontBuild = true;

  installPhase = ''
    runHook preInstall
    mkdir -p $out/libexec/blood $out/bin
    cp -a . $out/libexec/blood/
    chmod 0755 $out/libexec/blood/blood
    ln -s ../libexec/blood/blood $out/bin/blood
    runHook postInstall
  '';

  doInstallCheck = true;
  installCheckPhase = ''
    runHook preInstallCheck
    "$out/bin/blood" --version | grep -q '^blood ${version} '
    test -f "$out/libexec/blood/std-store/sysroot.k2"
    test -f "$out/libexec/blood/share/skill/SKILL.md"
    runHook postInstallCheck
  '';

  meta = {
    description = "Blood ${version} compiler toolchain (prebuilt official release)";
    homepage = "https://github.com/anomalyco/blood";
    license = lib.licenses.mit;
    platforms = [ "x86_64-linux" "aarch64-darwin" ];
  };
}
