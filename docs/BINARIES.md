# Single-file binaries

Each binary is `aiinfra` with Node.js built in: one file per platform and nothing to install first. It runs every
command the npm package has: the CLIs, the MCP server and `aiinfra up`/`doctor`. It is built from the same files
`npm pack` ships.

| File | Platform |
| --- | --- |
| `aiinfra-linux-x64` | Linux, x86-64 |
| `aiinfra-linux-arm64` | Linux, Arm64 (Graviton, Grace, Ampere) |
| `aiinfra-darwin-arm64` | macOS on Apple silicon |
| `aiinfra-win-x64.exe` | Windows, x86-64 |

Releases carry the four files and `SHA256SUMS` (from the first release after 0.7.0; earlier releases have none). A pull request that
changes the build, or a manual run of the **Binaries** workflow, leaves them as workflow artifacts for 14 days.

## Install

Linux and macOS:

```bash
curl -fLO https://github.com/hardikashah-eng/AIInfraTools/releases/latest/download/aiinfra-linux-x64   # or -linux-arm64, -darwin-arm64
curl -fLO https://github.com/hardikashah-eng/AIInfraTools/releases/latest/download/SHA256SUMS
sha256sum --ignore-missing -c SHA256SUMS          # macOS: shasum -a 256 --ignore-missing -c SHA256SUMS
chmod +x aiinfra-linux-x64
sudo mv aiinfra-linux-x64 /usr/local/bin/aiinfra
aiinfra --help
```

On **macOS** the file is unsigned, so Gatekeeper blocks a downloaded copy. Remove the quarantine flag once:
`xattr -d com.apple.quarantine aiinfra-darwin-arm64`. Otherwise, open it once from Finder with right-click → Open.

On **Windows** (PowerShell), download `aiinfra-win-x64.exe` and `SHA256SUMS` from the release, then check the hash:

```powershell
(Get-FileHash .\aiinfra-win-x64.exe -Algorithm SHA256).Hash.ToLower()   # compare with its line in SHA256SUMS
.\aiinfra-win-x64.exe --help
```

The file is unsigned, so SmartScreen may say "Windows protected your PC" on first run. Choose **More info → Run
anyway**, or rename it to `aiinfra.exe` and put it in a folder on your `PATH`.

## One command per tool

A copy or link named after one of the package's commands runs that command, so these are the same:

```bash
aiinfra fleetops query demo
ln -s /usr/local/bin/aiinfra /usr/local/bin/fleetops && fleetops query demo
```

The names are `aiinfra`, `fleetops`, `gpu-health`, `gpu-ledger`, `harness-ledger`, `inference-sizer`, `inference-ops`,
`fleetscope`, `fix-skew` and `aiinfra-mcp`. Any other name runs `aiinfra`.

## Where the files go

On first run the binary checks its embedded files against their SHA-256 and extracts them once, about 7 MB. The
location, in order:

1. `AIINFRA_HOME`, if set;
2. `%LOCALAPPDATA%\aiinfra-tools` on Windows;
3. `~/Library/Caches/aiinfra-tools` on macOS;
4. `$XDG_CACHE_HOME/aiinfra-tools`, or `~/.cache/aiinfra-tools`, on Linux.

Each version gets its own folder, `<version>-<payload hash>`. It is written to a temporary folder and renamed into
place, so a crash or a second process never sees half a tree. `aiinfra --aiinfra-binary-info` prints the version,
the hash and the folder. Old versions' folders are not removed: delete them when you upgrade.

## What it does not do

- It runs only the scripts bundled in it. A path to any other script is refused.
- Node.js options (`--inspect`, `-e`, `--require`, `--max-old-space-size`…) are refused with a message. For those,
  use the npm package with `node` or `npx aiinfra-tools`.
- No macOS Intel build: no Intel macOS runner label has been confirmed for this repository's CI. On an Intel Mac, use
  `npx aiinfra-tools`.
- It is unsigned. Signing needs an Apple Developer ID and a Windows code-signing certificate held as repository
  secrets; the build has no signing step yet.
- Optional native modules that the npm package can use when installed beside it (DuckDB for the Parquet store) are
  not bundled, so the store uses its JSON backend.

## Build one yourself

On the platform you want a binary for, with Node.js 22 or later:

```bash
node scripts/build-binary.mjs            # → dist/bin/aiinfra-<os>-<arch>[.exe] and .sha256
AIINFRA_BINARY=dist/bin/aiinfra-linux-x64 node --test tests/binary.test.mjs
```

It packs the files `npm pack --dry-run` lists into one gzipped payload (an index and the bytes). It writes a Node.js
single executable application config with the payload, its metadata and
[scripts/sea/launcher.cjs](../scripts/sea/launcher.cjs) as the main script, copies the Node.js binary, and injects the
blob with `postject` (fetched with npx; `--postject PATH` to use your own). On macOS it removes Node's signature
first and signs the result ad hoc, as the
[Node.js documentation](https://nodejs.org/api/single-executable-applications.html) describes. The CI workflow is
[.github/workflows/binaries.yml](../.github/workflows/binaries.yml).
