---
version: 1
slug: "web-src-pages-allocation-tsx"
primary_target: "web/src/pages/Allocation.tsx"
related_targets: ["web/src/allocation.css","web/src/components/AssetClassificationEditor.tsx","web/src/asset-theme-editor.css"]
---

## Purpose
Operate surface at /allocation for a single local investor. Show the structure of all recorded assets, trace groups to holdings, and maintain classifications.

## Composition and interaction
Inherit the established light/dark CSS tokens and tabular numbers. Show a positive-assets minus liabilities equation with concentration metrics, then a segmented asset-type proportion bar and investment themes. Use consistent asset-type colors in the global bar and each theme's composition bar. List a theme's members, amounts, and percentages directly in its row. Themes are the only classification concept in the UI; there is no separate industry, platform, or holdings-detail view. The inline theme editor selects one asset, offers theme checkboxes and a save action, and can restore automatic themes. New themes can be created and selected in place; stablecoin classification and custom theme name management are secondary expandable controls.

## Boundaries and data truth
Current USD values only. Keep stock and crypto ledgers separate. Preserve platform-level option directions. Show missing prices and unknown cash explicitly; partial net value is not a lower bound. Themes can overlap, with a clear warning when percentages cannot be added. Include assets without themes in an unclassified group. MSTR, CRCL, related crypto companies, and crypto holdings share the automatic crypto ecosystem theme. Cash allocation includes positive broker balances and SGOV shares, excludes those holdings from concentration rankings, and keeps SGOV options as options. Stablecoins remain distinct from cash. No target limits, simulations, same-underlying consolidation, ETF look-through, Delta, or cross-market returns.

## States
First load, refresh, retained data on errors, empty holdings, no crypto snapshot, missing liability prices, unknown cash, manual and stale quotes, zero denominator, negative net assets, saved and failed theme edits, and unsaved edits while switching assets or closing. Theme summaries and member lists sit alongside each other on desktop and stack on narrow screens; member rows and the editor adapt without a wide detail table.
