# SLA/ETA Update in TV Tracker

This candidate is based on TV Tracker `4706e77` and Pace 1.5.18 `10fd956`. The desktop workspace is under **SLA Status → SLA/ETA Update → SLA Compare**. Alt+Shift+T opens the workspace. **Explore a demo** works without TitleVision or Google credentials.

## Pilot and cutover

1. Keep a backup of production TV Tracker before upgrading. Use a separate profile for pilot testing. Start with the default read-only setting.
2. Export History from both the standalone Pace panel and any separate pilot profile. The standard app uses its existing DataTrace Studio profile and cannot see those records automatically. In the integrated panel, use **History → Import history**. Conflicts abort the entire import. Compare saved and uncertain entries before enabling writes. Keep one active writer per set of orders. The extension and other PCs have separate local histories.
3. Sign in through TitleVision. Compare actual account, queue, product counts, timer colors, expanded comments and proposed deadlines in both workflows. Ground opens queue 24003. Online discovers All Active & Available. The capture URL is independently configurable. A preview does not create a numbered capture or publish to Sheets.
4. Test the inline editor and an Excel download, edit and upload in the same preview. A new preview or restart requires a fresh workbook and approval. Check the selected products and exact dates, times and comments.
5. The standard app starts with live actions off. Only after cutover is authorized, select **Settings → TitleVision → Allow reviewed SLA/ETA updates**, save and confirm. The preference lives in the encrypted desktop profile. Each batch still requires explicit approval. Check the exact reminder, matching queue task and History in each mode. If confirmation is missing, use **Check saved result**. Never clear the journal to retry.
6. To pause writes, finish or stop the run, clear the same setting and save. A launcher can force a mode for its process with `DATATRACE_ETA_WRITES` (`0` for read-only, `1` for reviewed updates). This locks the preference without changing its saved value. Quit the tray app before switching launchers. Keep History during rollback. Restoring a backup cannot undo reminders already saved in TitleVision.

If a network change interrupts a preview or the portal redirects to sign-in with saved credentials, Tracker discards the partial results and restarts both reads once. Another interruption ends that scan. This recovery path never repeats an update. If the account is unavailable or manual authentication is required, reconnect and start a new preview.

## Background refresh

In desktop settings, save TitleVision credentials, enable **Headless** and keep **Keep running in the system tray when the window closes** enabled. In **SLA/ETA Update → … → Background refresh & settings**, choose Online or Ground and 15, 30 or 60 minutes, then save. The schedule starts off. No Google connection or open ETA panel is required.

One preview checks both Ground and Online while the computer is awake and the app is running. The scheduler's queue setting chooses the tab shown after a scheduled preview. Each tab keeps its own results, selections, filters, drafts and workbook review during the session. Switching tabs does not access TitleVision. A manual refresh replaces both previews after confirming pending edits. The two source queries have different coverage, so the worker reads each and applies the original eligibility rules. Approvals still use fresh site checks. Switch sections, minimize or close to the tray. Expand Workspace activity in the bottom-right corner or hover over the tray icon for progress. Quitting stops the worker. The app stores the schedule in the local workspace and checks again after restart.

Scheduled scans never approve or submit updates. A manual preview, demo, open review, draft, workbook or unresolved submission can pause the next scan. Finish the review or exit the demo. A fully verified batch with no remaining proposals releases its preview for future refreshes. For a manual preview with no pending work use **Release preview for refresh** in the background settings and leave the section. If an exported workbook is no longer needed, start a fresh manual preview first. Approved updates use the same worker and keep running while you work elsewhere. The read-only launcher blocks approvals. The separate Live R4 EXE enables them. Live previews start with no selected products. Select only the intended products, check the review count, then approve.

## Architecture

- The React shell loads the panel only on first use. The panel talks to the authenticated desktop API. The host owns the worker, browser path, credentials and application lifecycle. Settings and capture workflows continue using TV Tracker's existing interfaces.
- `portal_worker.py` multiplexes messages over private pipes. The desktop capture runner and ETA engine share `eta/session.js`, the original sign-in function and capture reader. Overlapping previews of the configured queue can join before the first page is read. Separate queues, late arrivals, missing evidence and fresh save checks get independent reads. Browser state expires after 30 idle minutes. Capture-only sessions close after extraction.
- `eta/lib/site.js` runs the portal adapter through Puppeteer, with two bounded detail readers and sequential reviewed updates. `eta/lib/engine.js` and the policy modules own product eligibility, Eastern time, exclusions and verification. Report logic continues to use the original capture format and time rules.
- `eta/background.js` holds review state in memory. `eta/lib/journal.js` reserves each operation transactionally in `workspace/eta.sqlite` before submission. A restart discards approvals and keeps the last run and outstanding reservations. Backup v2 adds ETA operations to the existing archive when present. Restoring v1 preserves local ETA attempts. An older app requires a v1 backup.
- Pace release notices are optional and restricted to traceqlabs.com. TV Tracker delivers the embedded code. Preserve the Pace and SheetJS notices and confirm distribution rights before publishing.

## Recovery and history

Use **History → Check saved result** after a lost response or an interrupted save. TV Tracker signs in again if needed and reads the existing order and queue. It never clicks Add during this check. If confirmation is incomplete, preserve History and investigate the matching order before considering any further action.

Keep the original JSON backup when migrating from Pace. Old extension CSV exports can lack the arrival and operation identity required for duplicate protection. New TV Tracker CSV exports preserve the full record and can be imported unedited. Conflicting records stop the entire import.

## Validation

The [release checklist and local test results](SLA-ETA-QA.md) describe the offline checks and the remaining operator pilot. The Windows workflow runs the original regression suites, desktop lifecycle checks, portable Pace tests in `gsheet_dashboard/eta_tests`, and desktop-specific integration fixtures in `gsheet_dashboard/test_eta.cjs`. The latter intercept browser traffic and simulate the save destination. The old extension tests that require Chrome runtime messages, tab IDs, extension storage or IndexedDB do not run unchanged with the desktop adapters.

Keep a Windows pilot with the target browser, native Excel and designated Ground and Online products as a separate release check. Never run synthetic approvals against a live account.
