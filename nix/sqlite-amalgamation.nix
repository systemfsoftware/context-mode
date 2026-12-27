{ lib, fetchurl, stdenvNoCC, unzip }:
stdenvNoCC.mkDerivation {
  pname = "sqlite-amalgamation";
  version = "3.55.0";

  src = fetchurl {
    url = "https://sqlite.org/2026/sqlite-amalgamation-3550000.zip";
    hash = "sha256-w0CGJhWUIOMJb/eIJWSHh+uS4+ElDsuuHqCWz+sf14I=";
  };

  nativeBuildInputs = [ unzip ];

  dontConfigure = true;
  dontBuild = true;

  unpackPhase = ''
    unzip -q $src
  '';
  sourceRoot = "sqlite-amalgamation-3550000";

  installPhase = ''
    runHook preInstall
    install -Dm644 sqlite3.c sqlite3.h -t $out
    runHook postInstall
  '';

  meta = {
    description = "SQLite 3.55.0 amalgamation source (sqlite3.c and sqlite3.h)";
    homepage = "https://sqlite.org/2026/sqlite-amalgamation-3550000.zip";
    license = lib.licenses.publicDomain;
    platforms = lib.platforms.all;
  };
}
