# TV Tracker • Local shared sample

## Try it with two users

1. Double-click [Start-Worker-Sample.cmd](../Start-Worker-Sample.cmd). Keep the terminal open. The launcher builds the sample, starts a private database and a local Cloudflare Worker, then opens two TV Tracker windows. You can also select **Shared Worker sample** in SearchFix or Clarification Orders in the development desktop app after building the sample.
2. In **User 1 → Admin Panel**, approve **User 2** (ID ending 0002). Alternatively, create a single-use code for the pending user. The same approval covers both sections.
3. In **User 2 → Clarification Orders**, keep the default date range. Expect **4 requests on 1 unique order**. Expand a row to inspect the comment and author. One reply was on time but completion was late, so it counts in both Within SLA and Missed SLA.

   | Total | Within SLA | Outside SLA | Waiting | Missed SLA | Completed within SLA |
   |---:|---:|---:|---:|---:|---:|
   | 4 | 1 | 3 | 0 | 1 | 0 |

4. Open **SearchFix** in both windows. The three initial findings include one Accepted, one Disputed and one Needs review. In User 2, change **SF-DEMO-103** to **Accepted**. User 1 should see two accepted, one disputed and zero awaiting review. The original finding stays visible.
5. Click **Check now** in either window. Both profiles share the running status for that section. After completion the team review remains. User 1 can change the default 10-minute interval, set daily times in IST, or toggle Headless separately for each section. Select Off to pause automatic checks.
6. In User 1, open **Admin Panel → Revoke access**. The employee loses access to both sections. Close both windows normally to stop the Worker and discard the database. Starting again resets the approvals and all results.

## Local setup

Use Windows x64 with Node.js 22 or newer and Google Chrome. This workspace already has the local dependencies. For a fresh copy install dependencies with `npm.cmd ci` in `desktop`, `gsheet_dashboard/frontend`, `pilot` and `pilot/worker` where lockfiles are present. Use `npm.cmd install` for a folder without a lockfile.

From the pilot folder, run these checks in PowerShell.

```powershell
npm.cmd run build
npm.cmd test
Set-Location worker
npm.cmd test
npm.cmd run smoke
```

The desktop test writes screenshots to `outputs/Worker-Clarifications.png` and `outputs/Worker-SearchFix.png` in the workspace. Close other instances of the Worker sample before running it.

## Implementation and scope

- [launch.mjs](launch.mjs) starts [runtime.mjs](runtime.mjs) and the two-window desktop. PostgreSQL 17 and Miniflare use random loopback ports. Each session gets a new database, random secrets and two synthetic profiles on this PC. No database credentials go to the desktop. Forced termination can leave scratch data under `.local-runs`.
- [index.mjs](index.mjs) handles POST requests under `/v1/clarifications/` and `/v1/searchfix/`. The desktop main process sends a session key and a separate profile token. [transport.mjs](transport.mjs) only accepts a loopback server. The profiles simulate two people in one Windows session. This pilot does not authenticate real Windows accounts.
- [schema.sql](../schema.sql) creates the private tables and the shared API function. PostgreSQL grants one lease per section. An interrupted lease expires after 45 seconds without a heartbeat. Only complete results replace previous data. SearchFix review edits require the current version. Other windows refresh after writes and periodically poll for changes.
- Chrome uses offline fixtures. SearchFix has three predefined findings. Clarifications uses the tracker parser on one simulated order. No TitleVision login, Gemini analysis, customer files, Google Sheets, Supabase connection or existing tracker database is used.

## Aiven and Cloudflare handoff

The local Worker uses the Hyperdrive binding interface with a local PostgreSQL connection. The remote service, TLS path, pooling, quotas and cross-computer sync are untested. The [configuration](wrangler.jsonc) contains a placeholder binding ID and no Cloudflare credentials. This sample is for local use only.

For a future authorized staging test, use an empty, dedicated Aiven PostgreSQL database. Provision a restricted login named `tv_worker` separately from the database owner. The owner installs [schema.sql](../schema.sql) once and runs [verify-aiven.sql](verify-aiven.sql) to check grants and schedules. Both SQL files are tested locally. Do not run the installation on an existing tracker database.

Before enabling remote access, provide per-user enrollment and revocation over HTTPS, replace local session provisioning and the loopback transport, and validate Aiven server identity with the appropriate CA. Configure the HYPERDRIVE binding with the restricted login and disable query caching for this stateful API. Keep database passwords outside the app and repository. Confirm access controls and test with synthetic data from separate PCs before considering real orders.
