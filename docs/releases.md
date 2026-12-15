# Releases

**Every push to `main` publishes a release.** Pull requests run checks without
publishing. The [release workflow](../.github/workflows/release.yml) defines the
build matrix, bundled runtimes, signing, assets, and npm publication.

Release outputs include native installers, signed desktop updates, the public
`sessiongraph` launcher and `sessiongraph-app-*` npm packages, and checksums.
The launcher requires Node.js 24+; native installers bundle their runtime.
See [CLI installation](cli.md#install) for desktop command/PATH setup.

## Versions and retries

- Routine changes need no version bump. CI derives the next patch from stable
  tags, respects a higher `package.json` version, and stamps npm, Cargo, and Tauri
  versions during the build.
- Rerunning a tagged commit reuses its version. Published npm packages can only
  be skipped when they are public and identify that same commit.
- Never force-move release tags; npm versions cannot be overwritten.
- If GitHub cannot assign a hosted runner to a single native build, the
  [retry workflow](../.github/workflows/retry-release.yml) retries that job and
  its dependents while the commit is still `main`, up to three attempts total.
- Retry through **Actions → Release → Run workflow** on `main`. GitHub assets
  can be replaced on a rerun.

## Desktop updates

Updates must be signed for the exact release version and installed package format.
The app downloads and verifies updates automatically; **Update** installs and
restarts only after a user click. `ssg update` also explicitly installs a signed
desktop update and refreshes its bundled CLI. Downloads and failed installs/restarts can be retried.

Updater configuration lives in [tauri.release.conf.json](../src-tauri/tauri.release.conf.json)
and the [release scripts](../scripts/). Check these and the workflow before changing
release behavior.

## Platform limitations

Downloads support macOS ARM64/Intel, Windows x64, and Linux x64/ARM64. See the
[download links](../README.md#install) for installer formats.

macOS bundles are ad-hoc signed, not Developer ID signed or notarized. Windows
signing is not configured. Linux compatibility depends on the build host's glibc
and WebKit requirements; consult the workflow for current build hosts.
