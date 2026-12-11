# Dependency selection and owner-side fetch

## Competitor-first, security-reviewed pins

The revised stable set is pinned to Tauri **2.13.0**. GitHub advisory [GHSA-w28w-mhc8-qvjv](https://github.com/tauri-apps/tauri/security/advisories/GHSA-w28w-mhc8-qvjv) affects Tauri 2.0.0–2.11.5 and is fixed in 2.11.6 ([official 2.11.6 release](https://github.com/tauri-apps/tauri/releases/tag/tauri-v2.11.6)); the official [Tauri 2.13.0 release](https://github.com/tauri-apps/tauri/releases/tag/tauri-v2.13.0) is above that patched floor. The advisory concerns cross-webview access to queued channel/fetch IPC responses. No workaround is relied upon.

The previous pins (`tauri=2.5.1`, `tauri-plugin-autostart=2.5.0`) conflicted: the [official autostart changelog](https://github.com/tauri-apps/plugins-workspace/blob/v2/plugins/autostart/CHANGELOG.md) records its Tauri update to 2.6. They are replaced, not retained. Published official plugin manifests were checked through docs.rs source metadata:

| Crate | Exact manifest pin | Declared Tauri requirement | Rust MSRV | Declared license | Use |
|---|---:|---:|---:|---|---|
| tauri | 2.13.0 (`tray-icon`) | — | 1.92 | Apache-2.0 OR MIT | patched native shell/tray |
| tauri-build | 2.8.0 | — | 1.92 | Apache-2.0 OR MIT | build/config integration |
| tauri-plugin-autostart | 2.7.0 | `2.12` (`^2.12`) | 1.90 | Apache-2.0 OR MIT | optional user-enabled autostart |
| tauri-plugin-dialog | 2.9.0 | `2.13` (`^2.13`) | 1.94 | Apache-2.0 OR MIT | native source selection; also requires `tauri-plugin-fs 2.8.0` and plugin-build `2.8` |
| tauri-plugin-log | 2.10.2 | `2.12` (`^2.12`) | 1.90 | Apache-2.0 OR MIT | local diagnostics; plugin-build `2.7.1` |
| tauri-plugin-single-instance | 2.5.5 | `2.12` (`^2.12`) | 1.90 | Apache-2.0 OR MIT | one native app instance |
| image | 0.25.8 | — | — | MIT OR Apache-2.0 | JPEG/PNG/GIF/WebP/TIFF/BMP decode, resize, derivatives |
| image_hasher | 3.0.0 | — | — | MIT OR Apache-2.0 | perceptual similarity; confirmed compatible with image 0.25.8 |
| kamadak-exif | 0.6.1 | — | — | BSD-2-Clause | EXIF metadata for supported containers |

The highest plugin MSRV is 1.94, so the package `rust-version` is raised to **1.94**. The installed compiler is 1.100.1; no tool was installed or changed. The selected plugin Tauri ranges all admit Tauri 2.13.0; the dependency resolver and the fetch script additionally require exactly one resolved `tauri` version and exactly one `image` version from Cargo metadata. Source metadata references: [autostart 2.7.0](https://docs.rs/crate/tauri-plugin-autostart/2.7.0/source/Cargo.toml), [dialog 2.9.0](https://docs.rs/crate/tauri-plugin-dialog/2.9.0/source/Cargo.toml), [log 2.10.2](https://docs.rs/crate/tauri-plugin-log/2.10.2/source/Cargo.toml), [single-instance 2.5.5](https://docs.rs/crate/tauri-plugin-single-instance/2.5.5/source/Cargo.toml), [Tauri 2.13.0](https://docs.rs/crate/tauri/2.13.0/source/Cargo.toml), and [tauri-build 2.8.0](https://docs.rs/crate/tauri-build/2.8.0/source/Cargo.toml).

The owner-side dependency fetch completed successfully earlier in this task. `Cargo.lock` is the fetched lockfile and has been preserved; resolved `cargo metadata --locked --offline` verified the selected package versions, license strings, and exactly one `image 0.25.8`. All later Cargo checks and tests use `--locked --offline`; do not rerun the online fetch script. License metadata is evidence for the selected packages, not a claim that every transitive advisory has been independently audited. No Cargo registry retry or TLS workaround is used here.

## Fetch record (historical; do not repeat)

The reviewed workspace-only script was `tools/fetch-v3-dependencies.ps1`. It used the existing project-local `.cargo-home`, backed up the lockfile there, performed the owner-approved fetch, then verified exact pins, licenses, resolved image/Tauri versions and plugin compatibility through Cargo metadata. The owner-side run succeeded and the existing lock is now the source of truth. That network-capable setup script is intentionally not included in the delivery archive; the shipped source builds with `Cargo.lock` and locked offline commands.

## Previously locked direct/runtime dependencies

| Crate | Locked version | Declared license | Use |
|---|---:|---|---|
| axum | 0.7.9 | MIT | loopback HTTP API and embedded UI |
| rusqlite | 0.32.1 | MIT | SQLite catalog; bundled SQLite and backup features |
| tokio | 1.54.1 | MIT | async runtime/filesystem |
| serde | 1.0.229 | MIT OR Apache-2.0 | JSON data |
| serde_json | 1.0.157 | MIT OR Apache-2.0 | JSON API |
| sha2 | 0.10.9 | MIT OR Apache-2.0 | streaming source-file SHA-256 |
| uuid | 1.29.3 | Apache-2.0 OR MIT | persistent IDs |
| walkdir | 2.5.1 | Unlicense/MIT | recursive traversal |
| tempfile (test only) | 3.27.0 | MIT OR Apache-2.0 | synthetic tests |
