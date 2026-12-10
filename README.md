# PhotoFrame — Interactive Design Preview

This repository is the version-controlled home for the **PhotoFrame Sync 2.0** interactive UI prototype.

## Project contract

The authoritative product requirements, design corrections, architecture, development roadmap and current checkpoint are maintained in [PROJECT.md](PROJECT.md). PhotoFrame and PhotoDesk are now one product; the public repository remains an interactive demo, not the complete native application.

## Publishing
- Preview entrypoint: `index.html` at the repository root.
- GitHub Pages publishing source: `main` branch, `/(root)`.
- Live URL after Pages is enabled: https://drom31-id2.github.io/PhotoFrame/
- GitHub Free supports Pages for **public** repositories; private repository Pages requires an eligible paid plan.
- GitHub Pages is a **public website**, regardless of repository visibility.

## Privacy / safety
Do **not** commit real photos, personal file paths, EXIF GPS information, authentication secrets, API tokens, backups or database exports. The published preview must use synthetic or explicitly licensed demo images and a mock API. This repository does not replace the local PhotoFrame app, data store or photo library.

## Design contract
Dark Lavender Glass; horizontal text-only primary navigation; justified library layout; two-mode gallery/virtual photo desk; monolithic frosted lavender glass folders with defined reflective edges and covers; central sharp spatial viewer with progressively frosted sides; accessible, keyboard-friendly controls. Protect original photos and the existing desktop implementation.

## Status
Full standalone interactive prototype migrated from `PhotoFrame_Interactive.html`. All 80 sample items remain, with synthetic landscape illustrations replacing embedded raster images; no actual photo library is connected. Native desktop operations remain mock-only or unavailable in the browser. The repository retains the original UI's mock API, navigation, photo desk and gallery, and adds layered glass album covers and the spatial-viewer materials. JavaScript syntax validated before commit; browser acceptance testing remains open. See GitHub Actions for deployment status.
