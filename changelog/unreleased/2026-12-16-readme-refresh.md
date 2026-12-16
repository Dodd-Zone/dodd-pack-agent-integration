---
type: Changed
summary: "The README is a landing page: banner, how-it-plugs-in diagram, install with dodd packs install, live status badges."
---

## What changed
README only; no code, manifest or behaviour changed. The README opens with a light and dark banner,
a nav row and live badges (CI, latest release tag, the supported core range from `dodd.pack.yaml`,
license), then a card grid of what the pack adds, install through `dodd packs install`, and a
diagram of where the pack plugs into the dashboard. Long reference sections moved into folds. The
diagram is a PNG built from an HTML source in `docs/assets/src/` (`render.mjs` rebuilds it; the
fonts there are under the SIL Open Font License).
