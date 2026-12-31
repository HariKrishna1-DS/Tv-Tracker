# TV Tracker shared orders

The [2.1.8 test build](test218/builder.cjs) uses a direct Aiven PostgreSQL connection for Clarification Orders and SearchFix. The installer uses the public CA in [desktop/aiven/ca.pem](../desktop/aiven/ca.pem). Enter the restricted database password in Shared orders on each trusted Windows profile. Keep credentials out of source control. Only approved profiles can view orders. The designated source must select **Start sharing** before the application uploads saved results.

To inspect the latest shared data, select `tv_tracker_live` in Aiven's SQL editor and run the [read-only order queries](test218/aiven/Check-orders.sql) with an authorized database account. The queries show counts, clarification cycles and SearchFix findings with team reviews.

For the direct database integration test on Windows, install the locked dependencies in `pilot/worker` with `npm ci`. From the repository root run `node --test pilot/test218/aiven/database.test.mjs`. The test uses a disposable local PostgreSQL instance and fictional orders. No hosted Worker is required.

## Earlier development samples

For **SearchFix and Clarification Orders together**, open [Start-Worker-Sample.cmd](Start-Worker-Sample.cmd) and follow the [local Cloudflare Worker and PostgreSQL walkthrough](worker/README.md). The instructions below cover the earlier Clarifications-only sample.

This is a separate Windows desktop sample. The installed tracker and its local database are independent. It never reads staff logins, orders, existing captures or Google Sheets. Do not add real records. No installer or release is needed.

## Open both users together

Double-click **Start-Two-Users.cmd**. Open [the illustrated guide](Two-User-Guide.html) for the two-window walkthrough. User 1 starts in the Admin Panel and User 2 starts pending. Use **Switch to User 1** or **Switch to User 2** to move between windows. Close both to reset. Close an older single-profile sample session before switching modes.

The uninstalled TV Tracker development build also offers **Clarification Orders → Two-user test** when the pilot has been built before starting TV Tracker. Both entry points launch the same isolated sample. Run `node tests/desktop.mjs --two-users` after building to repeat the automated walkthrough and refresh its five local screenshots.

## Try it on one PC with manual profile creation

1. Double-click **Start-Sample.cmd** in this folder. The first window is the local Super Admin. Wait for the first automatic check. Chrome runs against an intercepted fictional order with networking disabled.
2. Keep the opening date range. The order finished yesterday in US Eastern time. All four requests have replies, so **Active Queue** and **Waiting** are empty. Select a card to filter. Select the order number to see the matching timestamp, author and comment. Use **Export** to save the matching rows.
3. Click **Open test profile**. In the first window, open **Admin Panel** and match the registration ID. Choose **Approve** or **Create code**. A code works once for 30 minutes. Enter it in the pending window. Use **Refresh list** if needed.
4. Confirm that both windows show the same results. The employee can use **Check now**. Only admins can change Headless and the team schedule. The Super Admin can grant or remove the Admin role. Select **Revoke access** to test removal.
5. Try Headless off and run another check. Both windows should show one running check. A visible Chrome window displays only the example. Turn automatic checks off, choose an interval or set daily times in IST. Closing every pilot window clears this local session. Start the normal TV Tracker separately as usual.

For development, use Windows with Node.js, npm, Chrome and the existing desktop and dashboard frontend dependencies. Install the locked dependencies with `npm.cmd ci` in this directory if missing. Run `npm.cmd start`, `npm.cmd test` and `npm.cmd run smoke` from this directory. The smoke test needs a built pilot and no other local pilot open.

## What to verify

| Card | Expected result on first run |
|---|---|
| Total Clarifications | 4 requests on 1 unique order |
| Within SLA | 1 |
| Outside SLA | 3 |
| Waiting for Clarification | 0 |
| Missed SLA | 1 |
| Completed Within SLA | 0 |

Within includes a reply exactly at SLA/NB. Missed and Completed Within are subsets of Within. The request durations in chronological order are 36 h 23 min, 7 h 31 min, 89 h 1 min and 5 min for the fixed December test. Remaining SLA equals deadline minus reply time. Queue Date comes from Out Time in US Eastern time. The interactive sample shifts the dates each Eastern day, so longer sessions can accumulate earlier sample orders. New and Existing compare active orders only.

## Sharing and recovery

- The default local session uses an in-memory PostgreSQL database (PGlite). The second window simulates a different profile on the same PC. The local test identities have no access to a hosted project.
- The optional hosted adapter requires a dedicated sample project, the reviewed schema in `schema.sql`, and an ignored `project.local.json` with `ref` and the project's publishable `key`. No server key belongs on a desktop. The schema is a single initial migration for an empty project. Keep the hosted mode disabled until deployment and controlled owner enrollment are approved and verified.
- Hosted enrollment uses a random per-profile credential encrypted by Electron safeStorage under the current Windows account in `%LOCALAPPDATA%\TvTrackerSample`. The database stores only its digest. The ID shown to the user cannot authenticate a profile. The database operator must independently verify the intended registration ID and designate one pending profile as owner. Registration alone never grants access. Do not copy profile vaults. This pilot uses registration credentials and has no hardware attestation.
- An approved open client can claim a due or manual check. PostgreSQL serializes claims, renews the assignment by heartbeat and rejects stale publications after 45 seconds without renewal. A successful publication updates the result version atomically. The schedule defaults to 10 minutes. Status refreshes also follow empty notification messages. Data and roles always come from the database.
- A connected client loads changes in pages of 250. A disconnected open window retains its current result in memory with a warning. It cannot fetch other periods offline. Reopening offline does not restore results. If all clients close, the hosted database would retain the last successful result until a client reconnects and resumes due checks.
- Search includes completed records for one year after completion and keeps unresolved records eligible regardless of age. This is a visibility rule. No permanent deletion policy was installed. The demo publisher accepts only a complete four-request fictional example. Earlier unresolved orders, multiple products and uncertain comments are covered by separate fixtures.

## Validation and cost assumptions

Local tests use an embedded database that serializes queries. They simulated 25 profiles contending for one assignment and reading one version. Two desktop windows exercised approval, permissions, the six KPIs and shared lock in both browser modes. Tests covered expiry, failed and duplicate submissions, disconnection, recovery, revocation, SLA ties, same-minute requests, mirrored comments and a second product. The Supabase client test substitutes a local transport. No hosted concurrency, real Windows account switching, locked or sleeping PC behavior, live portal access or internet delivery has been verified.

The synthetic year of 13,200 requests plus boundary records used about 21.8 MB including indexes locally. A status result used about 272 bytes, four rows about 2.8 KB and a one-day response with an open order about 41 KB. These are fixture measurements, separate from hosted project overhead.

For 25 users, 8 hours per day and 22 days per month, a 45-second idle refresh gives 352,000 status reads. A 10-minute interval plus five manual checks per day gives 1,166 checks. Two notifications per check at 26 messages each would be about 60,632 Realtime messages before reconnects and access changes. At 12 additional RPCs per user per check, budget about 702,000 calls plus history pages. The pilot uses database calls and no Edge Functions.

An illustrative monthly transfer budget is about 2.6 GB. This assumes 1.5 KB per call including overhead, 8 days per initial load plus one reconnect per user per day, 7 days per worker read, four 30-day searches per user per month and 25 full-year searches in total at 41 KB/day, plus a margin for changed rows. Heavy searches, longer checks or continuous operation can exceed this estimate. Compare actual usage before rollout against [Supabase allowances](https://supabase.com/docs/guides/platform/billing-on-supabase) including 500 MB database per Free project, 5 GB egress and 2 million Realtime messages. The estimate is not a hosted measurement or cost guarantee.

Before live use, review access controls, abuse protection, company approval, owner recovery, backup and deletion policy, capacity, physical-device tests and actual usage. The pilot does not enable live extraction or production synchronization.
