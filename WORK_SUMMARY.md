
## 2026-09-05 — Synced section 3 controls

- Added miner burn and TAO emission sliders to section 3 using the same values, ranges and change handlers as section 1.
- Both sections update the shared scenario immediately, including target-price scenarios and inverse emission-to-burn solving.
- Added section-specific accessible explanatory text.
- Validation: npm test passed (production build and all 11 tests); git diff --check passed.

## 2026-09-05 — Swap sections 1 and 3

- Moved net chain-buy pressure to section 1 and gross allocation value gap to section 3; alpha cap remains section 2.
- Updated section numbers, navigation order, cross-references and method notes while preserving shared slider state and anchor IDs.
- Corrected the synced slider note to use the existing note styling.
- Validation: production build and all 11 tests passed; git diff --check passed.

## 2026-09-05 — Default EMA scaling

- Enabled the EMA demand scaling checkbox by default and restored that default on price reset, subnet changes and successful snapshot refresh.
- Users can still turn scaling off for spot-only scenarios.
- Validation: production build and all 11 tests passed; git diff --check passed.
