{
  description = "context-mode build toolchain — Blood 0.0.24, Node 24 and the SQLite 3.55.0 amalgamation";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
  };

  outputs = { self, nixpkgs }:
    let
      lib = nixpkgs.lib;
      systems = [ "x86_64-linux" "aarch64-darwin" ];
      forEachSystem = fn:
        lib.genAttrs systems (system: fn (import nixpkgs { inherit system; }));

      blood = pkgs: import ./nix/blood.nix {
        inherit (pkgs) lib fetchurl stdenvNoCC;
        inherit (pkgs) autoPatchelfHook glibc;
      };

      sqliteAmalgamation = pkgs: import ./nix/sqlite-amalgamation.nix {
        inherit (pkgs) lib fetchurl stdenvNoCC unzip;
      };

      contextMode = pkgs: pkgs.callPackage ./nix/context-mode.nix {
        blood = blood pkgs;
        sqliteAmalgamation = sqliteAmalgamation pkgs;
        src = self;
        rev = self.rev or null;
      };
    in
    {
      packages = forEachSystem (pkgs: {
        blood = blood pkgs;
        sqlite-amalgamation = sqliteAmalgamation pkgs;
        context-mode = contextMode pkgs;
        # The shell reader's sources alone, for a build outside this repository.
        shell-reader = pkgs.runCommand "context-mode-shell-reader" { } "cp -r ${./blood/shell} $out";
        default = blood pkgs;
      });

      devShells = forEachSystem (pkgs:
        let
          shell = withNode: pkgs.mkShell ({
            packages = [
              (blood pkgs)
              (sqliteAmalgamation pkgs)
            ] ++ lib.optionals withNode [ pkgs.nodejs_24 pkgs.pnpm_12 ]
              ++ lib.optionals pkgs.stdenv.hostPlatform.isLinux [ pkgs.clang pkgs.lld ];
            SQLITE_AMALGAMATION = "${sqliteAmalgamation pkgs}";
          } // lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
            # Blood compiles C sources and links with the clang/lld from this shell.
            # Link against the pinned glibc but keep the portable /lib64 interpreter and
            # drop the dev shell's own rpath, so release-out/hook runs without Nix.
            BLOOD_CC = "${pkgs.clang}/bin/clang";
            # The wrapped clang adds a flag that a WebAssembly target refuses.
            WASM_CC = "${pkgs.clang.cc}/bin/clang";
            # Without this Blood takes the first wasm-ld it finds, an older one on a machine that has LLVM installed.
            BLOOD_WASM_LD = "${pkgs.lld}/bin/wasm-ld";
            NIX_DYNAMIC_LINKER_x86_64_unknown_linux_gnu = "/lib64/ld-linux-x86-64.so.2";
            NIX_NO_SELF_RPATH = "1";
            # glibc 2.34 refuses a binary with GLIBC_ABI_DT_RELR (added in 2.36).
            shellHook = ''
              export NIX_LDFLAGS="''${NIX_LDFLAGS:-} -z nopack-relative-relocs"
            '';
          });
        in {
          default = shell true;
          # Same toolchain without Node, so CI uses its own setup-node line.
          ci = shell false;
        });

      checks = forEachSystem (pkgs: {
        blood = blood pkgs;
        sqlite-amalgamation = sqliteAmalgamation pkgs;
        context-mode = contextMode pkgs;
      });
    };
}
