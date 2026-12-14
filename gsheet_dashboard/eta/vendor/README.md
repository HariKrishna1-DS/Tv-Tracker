# SheetJS Community Edition

Pace bundles the official SheetJS 0.20.3 ECMAScript module locally for Excel files. It is loaded only when encoding or decoding a workbook; extension pages never load scripts from a CDN.

- Installation documentation: https://docs.sheetjs.com/docs/getting-started/installation/standalone/
- Source artifact: https://cdn.sheetjs.com/xlsx-0.20.3/package/xlsx.mjs
- License: `LICENSE-SheetJS.txt` (Apache 2.0)
- Downloaded: 2026-09-28
- SHA-256: `1a0fb062ee9781b13f6687371b202aaefc53b6ce55b530c027e01f9c087b77db`

The integrity check in `scripts/check.mjs` pins this exact dependency. Updating the library requires reviewing its provenance, updating the hash and running the workbook and browser regression tests.
