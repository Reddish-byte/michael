# Project investigation (updated 26 Nov 2026)

Only what was actually opened or read is stated as fact.

## Public showcase (`src/data/projects.ts`)
| Project | What was verified | Showcase label |
|---|---|---|
| **kon-re.com** | Live site titled "Kon-re Energy Limited" (Nigerian energy-investment company), published on **Framer**. Real screenshot captured. This is *not* Twin Estate. | Live |
| **Aurelia · Meridian Quay** (`incandescent-piroshki-c4914f.netlify.app`) | Opens live: waterfront real-estate development, real-time 3D scene, "Book a viewing". Netlify-hosted build, no custom domain given. Not matched to any other project name. | Hosted preview |
| **Posh Men** (`reliable-frangollo-f5ede1.netlify.app`) | Opens live: "POSH MEN — The Art of Being", gold-on-black luxury menswear. Screenshots + a 7 s clip captured. `poshmen.design` itself was unreachable from the build sandbox; checkout was not tested. | Hosted preview |
| **Posh Galleria** (`poetic-figolla-6a1566.netlify.app`) | Opens live: "Luxury Interior Design — Where Space Becomes Art". Screenshots + clip captured. Note it presents as **interior design**, not fashion/e-commerce. `poshgalleria.design` unreachable from the sandbox. | Hosted preview |
| **Twin Estate** | Owner states Phase 1 proposal + research are complete (`research/TWIN_ESTATE_PROPOSAL.md`, `research/video-shot-map.jpg`). **The folder `/home/user/twin-estate` does not exist in this environment, so none of it was read.** Shown only as a proposal; no design shown. | Proposal only |

## Deliberately NOT published
Internal/confidential company software is **not listed, described, screenshotted or named** anywhere in the public site or this repository.
Development approval is not permission to publish a case study. Add such work to `src/data/projects.ts` only on the owner's explicit say-so.

## What could not be inspected (needs your help)
- **Twin Estate folder** and its proposal/shot map — not present here. Attach the repo/folder (or paste the files) and its card can be built from the real material.
- **The confidential internal system you described** — its bundle is not on this machine, so nothing about it was inspected or is claimed anywhere.
- Custom domains for the Posh sites and Aurelia; whether Aurelia belongs under another project name.

## React Bits
Five React Bits components are now vendored and used (sources copied exactly as supplied): **PatternWaves** (hero background), **CrystalizedBall** (About), **CircularCarousel** (the reel), **RippleDistortion** (the lab), **FolderFloat** (assets prompt). Dependencies added: `ogl`, `matter-js`. Each mounts lazily and renders only while visible.

## Adding your own assets
Drop images/clips into `public/media/` and add or edit an entry in `src/data/projects.ts` (`preview` = still, `video` = short mp4). Stills automatically appear in the 3D showcase and the reel; clips play in the project's expanded view. Keep clips short (<10 s, ~1 MB) and muted.
