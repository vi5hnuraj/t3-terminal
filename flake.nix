{
  description = "T3 Terminal dev shell";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = { nixpkgs, ... }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" ];
      forAllSystems = nixpkgs.lib.genAttrs systems;
    in
    {
      devShells = forAllSystems (system:
        let
          pkgs = import nixpkgs { inherit system; };
          creCli =
            let
              arch =
                if pkgs.stdenv.hostPlatform.isx86_64 then "amd64"
                else if pkgs.stdenv.hostPlatform.isAarch64 then "arm64"
                else throw "unsupported CRE CLI architecture";
              hash =
                if arch == "amd64" then "sha256-m9d+bKsaRwaai/OkqcLKDbIfUaiqvkmRDQVWIBpzWzM="
                else "sha256-SIbbKkoJ2xIse2gK7RonpwB68jUNvjMUxB717Be7b4c=";
            in
            pkgs.stdenvNoCC.mkDerivation {
              pname = "cre-cli";
              version = "1.20.0";
              src = pkgs.fetchurl {
                url = "https://github.com/smartcontractkit/cre-cli/releases/download/v1.20.0/cre_linux_${arch}.tar.gz";
                inherit hash;
              };
              nativeBuildInputs = [ pkgs.autoPatchelfHook ];
              buildInputs = [ pkgs.stdenv.cc.cc.lib ];
              sourceRoot = ".";
              installPhase = ''
                runHook preInstall
                install -Dm755 cre_v1.20.0_linux_${arch} $out/bin/cre
                runHook postInstall
              '';
            };
        in
        {
          default = pkgs.mkShell {
            packages = [
              pkgs.bun
              pkgs.cloudflared
              creCli
              pkgs.foundry
              pkgs.nodejs_22
              pkgs.openssl
              pkgs.pnpm
              pkgs.jq
            ];
          };
        });
    };
}
