# TV Tracker SLA/ETA Update — knowledge transfer

**Status** — R8 local candidate, 14 December 2026
**Purpose:** Describe the current implementation, verified behavior, decisions and open questions. This document records the test build and does not approve a production release.

## 1. Objective and scope

Integrate Pace's ETA update workflow into TV Tracker under **SLA/ETA Update**, between SLA Status and SLA Compare. The goal is to keep TV Tracker's existing reports and capture workflows working while users review and send ETA updates and continue working elsewhere in the app.

The standard build starts with live submissions off. The operator may enable reviewed updates in desktop settings after reconciling History. Earlier live pilots used a separate profile. R8 validation used synthetic orders. Release acceptance remains pending.

## 2. Current user workflow

1. Open SLA/ETA Update and choose Online or Ground.
2. Sign in to TitleVision when requested and run a preview. Preview reads data and creates proposals. It does not submit changes.
3. Review the counts and orders. Live previews start with no products selected. Select the intended products and open the review.
4. Review the proposed Eastern date, time and comment. Individual editing, bulk editing and an Excel export/edit/import workflow are present. Their live acceptance status is listed below.
5. Explicitly approve the selected batch. The worker checks the current account, queue, product, status and order information before submitting. Updates are processed sequentially.
6. Check the run result and History. The worker verifies the new reminder, prior reminders and corresponding queue ETA and comment. An uncertain result must be checked with **Check saved result** before considering another submission.

The app can continue an approved run while the user changes sections or minimizes it. Closing to the tray keeps the app running when configured. Quitting stops the worker.

## 3. Current eligibility and ETA rules

These describe current code, not newly approved business policy. Product identity and task status must be valid. Unreadable or conflicting information can require review or exclusion.

| Workflow | Current candidate selection |
|---|---|
| Online | Online tasks with an overdue ETA or SLA, or one due within two hours. A current ETA takes precedence over an older SLA timer. A red timer can trigger a further check. A blank comment alone does not qualify an Online order. |
| Ground | Ground tasks with a blank ETA comment or an overdue ETA or SLA. A due-soon, non-overdue timer alone does not qualify. |
| ClientReview | Temporarily excluded while the Partner/Manager ETA mapping is investigated. |

For a Ground blank-comment order, the current initial proposal uses the product's readable SLA/NB calendar date at 5 PM Eastern. The date is retained even on a weekend. If that time has already passed, the order requires review.

For other automatic proposals, the current code starts from the Eastern preview date and uses five weekdays for a blank comment or a Maryland or Pennsylvania order. Otherwise it uses two weekdays for the applicable red timer and zero weekdays for a non-red timer. The relevant red timer is the current ETA when one exists and otherwise the SLA. The calculated time is 5 PM Eastern. A reviewed ETA is authoritative and is not recalculated by this automatic rule.

An active proposal must be no more than 30 minutes old and its target must still be in the future. A target can still be future but operationally too soon. There is currently no agreed minimum completion window. Holiday treatment and the business basis for the existing rules need confirmation before any rule change.

## 4. Reminders and comments

The tested flow adds a new ETA reminder and retains the earlier reminder. In both live tests the old reminder remained visible and the queue reflected the new ETA and approved comment. The generated comment depends on the deadline, evidence and order context. Reviewers can edit it before approval.

**Open question:** whether TitleVision considers an earlier reminder active, and whether it should be completed, dismissed, edited or retained unchanged. The live tests establish visibility and queue reflection, not the lifecycle of old reminders. Do not infer that retaining a reminder automatically makes it inactive.

## 5. Capture, scheduling and architecture

Ground uses its configured Ground queue. Online discovers the All Active & Available queue. The capture URL for existing Tracker reporting is independently configurable. The desktop capture and ETA engine share the browser session and capture infrastructure. Compatible overlapping reads can share a traversal under specific conditions. Separate queues and final save verification use independent reads.

One preview reads Ground and Online in the same session. Both results become available together. Each tab retains its own review, selection and workbook. Switching tabs makes no portal request. A failed scan discards both partial results. Approval still requires fresh order checks.

The optional background schedule is off by default. With configured credentials, headless mode and the app running, it previews both queues every 15, 30 or 60 minutes while the computer is awake. The chosen workflow controls which tab opens. Scheduled previews cannot approve or submit. Drafts, reviews, workbooks or unresolved results can hold a scheduled refresh. A transient network loss or sign-in redirect can restart a read once. Unattended operation still needs a full shift on the target computer.

## 6. Safety, recovery and History

- The local journal reserves an operation before submission to help prevent duplicates. An interrupted or ambiguous save is checked against TitleVision before any retry.
- R5 detects the observed TitleVision Order Task Alert and makes one fresh queue read. It still validates the account and order before proceeding. It does not automatically repeat the form submission.
- The R4 Ground attempt encountered that site alert and History recorded **Nothing was submitted**. A fresh website view showed the old reminder. In R5, the user approved a new attempt, which succeeded.
- History is local to the workspace. Different PCs and the Pace extension have separate histories. Reconcile Pace History and avoid multiple writers on the same orders during migration.
- Current activity follows the selected tab. Earlier run evidence survives restart. Fresh proposals and approvals require a new scan.
- One prior Ground batch had one confirmed and one uncertain result. The uncertain reservation must remain blocked. Use read-only verification and check the exact product before considering any further action.

## 7. Verification completed

| Check | Evidence and limit |
|---|---|
| Online overdue update | One approved live order updated. New reminder, exact comment, queue entry, prior reminder and History verified. |
| Ground overdue update | One approved live order updated and verified in the same way. |
| Fresh previews after live updates | Online ready count fell from 3 to 2. Ground fell from 12 to 11, with the remaining 11 blank-comment candidates. |
| Automated tests | 421 ETA tests and 8 additional browser/integration checks passed in the recorded R5 test run. |
| Packaged offline test | Simulated queue-alert recovery, a single Ground save, lost Online response, interrupted-save reconciliation, scheduled preview, tray use, Excel validation and History persistence. Requests used synthetic data. |
| Detached frame | Neither successful live run encountered one. This does not prove every browser failure is resolved. |

The earlier live cases describe the R5 pilot. See [QA notes](SLA-ETA-QA.md) for the later bulk incident, the delayed-save reproduction and R8 offline results.

## 8. Open items and questions

| Topic | What needs clarification or verification | Suggested owner |
|---|---|---|
| Reminder lifecycle | How does TitleVision treat an earlier ETA reminder after a new one is added? Is it still active and what history must be retained? | TitleVision or operations owner |
| ETA promises | What minimum lead time is realistic by product and client? How should weekends, holidays, time zones and conflicting client deadlines be handled? | Operations and client/SLA owners |
| Scope of combined scan | Reconfirm coverage of both source queues after any TitleVision changes. Keep separate eligibility and identity checks. | Engineering with operations validation |
| Individual edits | Confirm custom dates, times and comments on designated live Online and Ground products and verify the resulting website data. | QA and authorized operator |
| Bulk updates | Confirm selection, different and shared edits, partial failures and results on designated live products. | QA and authorized operator |
| Excel | Validate native Excel export, edits, import, malformed or stale files, review and live submission. | QA and authorized operator |
| Other eligible cases | Validate Ground blank comments and Online due-soon orders on designated live products. | QA and operations |
| ClientReview | Resolve Partner/Manager ETA mapping before changing the current exclusion. | Product and TitleVision owners |
| Reliability | Test session renewal, network loss, browser recovery, sleep/wake and overnight tray operation. Define acceptable recovery time and monitoring. | Engineering and QA |
| Release | Validate signed packaging, installed Excel, upgrade, backup, rollback, permissions and distribution rights. | Release owner |
| UI | Collect operator feedback on the paired preview and review screens. | Product and engineering |

## 9. Decisions recorded and proposals

**Current decisions and constraints** are to retain existing workflow rules until reviewed, require explicit review and approval for live submissions, preserve History, avoid blindly repeating uncertain saves, and keep ClientReview excluded pending investigation.

**Proposals awaiting agreement** include a combined dashboard and a configurable minimum completion window. No lead-time change has been applied.

The user has requested live checks of editing, bulk and Excel flows. Choose concrete eligible orders and review their exact changes before conducting those checks. Zero downtime cannot be guaranteed when TitleVision, connectivity and authentication are external dependencies. Define a measurable availability and recovery target instead.

## 10. Reference material

- [Implementation and operator notes](SLA-ETA.md)
- [Pilot and cutover](SLA-ETA.md)
- [QA notes](SLA-ETA-QA.md)
- [Eligibility and deadline rules](gsheet_dashboard/eta/lib/rules.js)
- [Desktop integration and review state](gsheet_dashboard/eta/background.js)
