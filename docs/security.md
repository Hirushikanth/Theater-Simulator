# Security notes

## Dependency policy

- Dependencies that ship inside the app must have zero known vulnerabilities.
- The release gate is `npm run audit:prod`
  (`npm audit --omit=dev --audit-level=high`), also run by CI.
- Advisories that exist only in build/packaging tooling are reviewed and
  recorded here instead of being forced to a fixed version that breaks the
  build.
- Run `npm run audit:all` before every release.

## Accepted build-tool advisories

Last reviewed: 2026-12-05
Toolchain: electron-builder 26.18.1 / app-builder-lib 26.18.1 / node-gyp 12.4.0

`npm audit` (full tree) currently reports 12 findings: 11 moderate and 1 high.
`npm audit --omit=dev` reports **0**. None of the affected packages are present
in the packaged app.

| Area | Findings | Why it does not ship |
| --- | --- | --- |
| `@electron/asar`, `@electron/universal`, `app-builder-lib`, `dmg-builder`, `electron-builder`, `electron-builder-squirrel-windows` | 1 each (moderate) | Packaging tools; only run on the build machine |
| `electron-winstaller`, `temp` | 1 each (moderate) | Windows Squirrel packaging only; releases use NSIS |
| `glob`, `minimatch`, `rimraf` | 1 each (moderate) | Transitive build helpers |
| `tar` | 1 (high) | Reached only through `node-gyp` when extracting Node headers |

### Why the `tar` high cannot be fixed yet

`npm audit` flags `tar@7.5.24` (via `app-builder-lib` and `node-gyp`). The
patched release is `tar@8.1.3`, but node-gyp 12.4.0 and 13.1.0 both still call
the tar 7 streaming API. Forcing the override:

```json
"overrides": { "tar": "^8.1.3" }
```

makes header extraction fail with `TypeError: extract needs input or file`, so
`npm ci` and native rebuilds are no longer reproducible. There is no patched
tar 7.x release. The same blocker applies to electron-builder 27, which still
depends on `tar@^7.5.7`.

The remaining moderates are fixed by electron-builder 27 (it updates
`@electron/asar`/`@electron/universal`/`minimatch` and drops the
`electron-winstaller` chain), but v27 is still an alpha and carries its own
packaging/config migration risk.

## Mitigations in place

- Release builds use `npm ci` from the committed lockfile.
- Electron artifacts are downloaded through `@electron/get` with checksums.
- Node headers come from `nodejs.org` over HTTPS.
- Production dependencies are audited in CI on every build.
- Build releases from this repository's reviewed commits, not untrusted forks.

## Revisit when

- electron-builder 27 becomes stable.
- node-gyp supports tar 8, or tar 7 receives a patched release.
- `npm run audit:prod` reports any finding.
