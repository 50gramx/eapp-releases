# eapp-releases

Public release channel for Eutopia/EVO products.

This repo is intentionally public and artifact-focused. Private source, signing
secrets, contract authoring, and product-specific build logic stay in private
repos. The static catalog in this repo is generated from:

- `eapp-interaction-contracts` brand/product metadata
- release metadata JSON published with each build

## Generate Catalog

From this repo:

```powershell
node tools/generate-catalog.mjs `
  --contracts-root ..\eapp-interaction-contracts `
  --metadata-root data\releases `
  --github-releases-repo 50gramx/eapp-releases `
  --output data\catalog.json
```

The site is plain static HTML/CSS/JS and can be hosted through GitHub Pages.

## iPhone and iPad uploads: the Apple upload budget

TestFlight refuses uploads for the whole Apple account once its daily limit is
reached ("Upload limit reached ... wait 1 day"). The limit is not published and
not fixed, so this repo learns it from Apple's own refusals instead of assuming it.

- **Ledger.** Every iOS upload's outcome (`accepted`, `refused`, `failed`) is one
  file in `data/upload-ledger/ios/`, written by `.github/apple_budget.py` and
  pushed by the build. Refusals keep Apple's stated wait.
- **Hold.** After a refusal, nothing is built or uploaded until Apple's wait has
  passed. With no wait in the message, the next UTC midnight. A forced run during
  a hold fails, because a refused upload restarts Apple's clock.
- **Learned allowance.** Per day: the uploads Apple accepted in the 24 h before the
  last refusal. Until one refusal has been seen, one upload per brand a day.
- **Weekly and stable reserve.** The busiest measured day of weekly and stable
  uploads on the platform; until one is measured, the number of brands whose
  catalog shows such a channel. Nightly never takes it.
- **Order.** `.github/ios_priority.json` first (portfolio, identity, pay, evo),
  then brands whose own contract or recipe changed, then brands whose only change
  is shared code (eapp-live or the in-app gram). Within a group, by usage: GitHub
  release download counts in `data/catalog.json`; alphabetical on ties.
- **Shared code.** A brand whose only change is shared code uploads at most once
  in 24 h. A brand left out of the day's allowance is not built; its marker stays
  old, so a later run takes it.
- **Where the numbers show.** Each run writes the budget, hold, ranking source and
  every decision to its job summary.

The cadence dispatcher (`build-cadence.yml`, `cadence-gate.sh`) does not dispatch
iOS. A dispatch with `brand_id` is a forced upload, and the 20 Dec 2026 burst came
from exactly that.
