# SLA/ETA pre-release checks

14 December 2026 · Windows x64 · local V3 candidate based on TV Tracker 4706e77 and Pace 1.5.18 (10fd956).

**Release pending acceptance.** The standard desktop build starts with submissions disabled. The desktop setting for reviewed updates is opt-in. Prior pilot executables use a separate History. The offline checks use synthetic orders and disposable Windows profiles. The candidate has not been published.

### R8 local release checks

The Windows candidate passed 505 Python tests, 32 desktop unit tests, 429 ETA tests, 10 browser integration checks and 79 workspace and report browser checks. The alternate RVSI queue fixture passed separately. The frontend change after the browser suites aligned the new setting with the existing checkbox style. The packaged desktop test checked that setting in the final build.

Packaged lifecycle, backup and restore, damaged connection vault recovery, stalled shutdown, and the isolated ETA scenario passed. The two Ground and two Online Excel selections each produced exactly one simulated receipt. Unselected products produced none. The tests below describe the covered scenarios.

The earlier local unpacked 2.0.6 build and R8 opened one disposable profile in the order baseline, candidate, baseline, candidate. The capture, encrypted username and unresolved reservation survived every transition. Run `node desktop/upgrade-smoke.cjs` with `PREVIOUS_DESKTOP_EXE` and `DESKTOP_EXE` pointing to two unpacked builds that support isolated profiles. This checks profile compatibility. A Windows installation and uninstall on a clean test machine remain separate release checks.

- Confirm a new or upgraded profile defaults to live updates off. Decline the enable dialog and verify that settings remain unchanged. In the isolated site fixture, enable the preference, restart and confirm individual, Excel and batch actions still require approval.
- Simulate a sign-in redirect while reading the second queue and a network interruption while reading the first queue. Require a fresh paired preview with no receipts. Persistent network failures must end the scan without either partial queue being available.
- Advance the scheduler clock by eight hours and exercise 96 further 15-minute intervals. Require one read per interval, no catch-up burst, and no work during connection recovery or another operation.
- Before release, keep unresolved pilot attempts blocked through History migration. Check exact products through read-only verification first. Real acceptance remains separate from the simulated scenarios.

### Post-R6 investigation and offline checks

A two-product Ground pilot produced one verified receipt and one unresolved reservation. The first product reached verification, but the subsequent read found no matching reminder or queue ETA. The recorded product and Eastern dispatch time matched the approved draft. The historical audit does not establish whether the server received or rejected that request. Keep that reservation blocked. Recheck it only through a read-only inspection.

The archived R6 verifier could navigate the submission tab after a 12-second DOM poll. In a controlled comparison with a 14.5-second simulated response, R6 navigated after 12.16 seconds and interrupted the pending operation. The patched verifier confirmed the same simulated response in 14.67 seconds with one queue check and no extra navigation. This reproduces one possible explanation for the pilot outcome.

- The worker observes main-frame order-page POST activity for diagnostics. It never uses transport status as proof of a save. On a delayed callback it continues checking within the command window. A fallback read uses a separate page. A pending writer is retired only when its request settles or its tab closes.
- Ambiguous results keep the durable reservation. Subsequent checks retain the original failure in History under **Audit details**. The diagnostics exclude HTTP bodies, request headers and URLs. **Check saved result** does not click Add.
- The editor and bulk review recalculate intact generated comments using the existing templates. Typed comments and workbook text remain operator-controlled. The review flags an unchanged original template that still describes a different ETA. Proposals later than a readable SLA/NB show the product time in Eastern. The existing deadline and eligibility rules still apply.
- The offline packaged test delays the first selected Ground save for 14.5 seconds. Both selected products must produce exactly one verified record each. The third product must remain untouched. It also covers scheduled preview, cached tabs, queue recovery, editor cancellation, Excel correction, interruption and restart.

The packaged check runs against a disposable QA copy, synthetic credentials, an isolated profile and intercepted test pages. No live reattempt or customer-facing acceptance test is part of this investigation.

| Post-R6 check | Result |
| --- | --- |
| ETA policy, workflow and regression tests | 429 passed, including 8 new checks |
| Desktop and shared browser integration fixtures | 10 passed |
| Desktop unit tests | 31 passed |
| Packaged desktop scenario | Passed with one receipt per selected product for Ground bulk and Online Excel edits. The original templates, manual overrides, SLA warnings, tab activity refresh, restart and interruption checks passed. |
| Source comparison | All ten checked panel and worker files in the offline copy matched the source. The shell used a QA-only startup guard with updater checks disabled. |

The remaining results below describe earlier baseline runs. The full Python and report browser suites were not rerun for this patch.

### R4 changes and live coverage

- Both workflows in the running R3 app reported the same detached frame. R4 checks the page, browser and main frame before navigation. Losing the browser invalidates cached sign-in pages and the session generation. A failed preview can restart from the beginning once. Never replay a submission to resolve a lost response.
- SLA/ETA status now uses Workspace activity. An interrupted result belongs in History. Use **Check saved result** and compare the exact product, Eastern deadline, comment, prior reminders and matching queue task.
- A prior read-only comparison against Pace 1.5.18 matched 168 Online and 62 Ground rows, including 16 proposed updates. That comparison shared order detail pages and started with empty local histories. It cannot establish how a new live submission will appear on the website.
- Before acceptance, verify a designated Online and Ground product with the operator. Record approval of each exact proposal, confirm both the saved reminder and the queue, and keep a single active writer. No real order or credential data belongs in this file.

## Local results

| Area | Passing checks | Scope |
| --- | ---: | --- |
| TV Tracker Python | 504 | Reports, data handling, desktop API, backup, scheduling and restore |
| TV Tracker desktop | 31 | Desktop settings, lifecycle logic and updates |
| TV Tracker browser | 79 | 32 workspace checks and 47 report checks |
| ETA policy and workflow | 418 | Eligibility, time zones, editing, Excel, verification, duplicate protection and failures |
| Desktop ETA integration | 4 | Shared queue traversal, restart, approval, scheduler and history round trip |
| Capture fixtures | 3 | Browser options, refresh and two-page extraction. The alternate RVSI path passed separately. |

The ETA suite includes 480 simulated approval cycles and a 1,200-product preview. These are functional checks on synthetic data. No production throughput or latency claim follows from them.

The original Pace suite passed 491 checks separately. Extension-only tests use Chrome extension APIs and IndexedDB. Their counts are separate from the integrated candidate. The desktop tests exercise Electron, the local server, the TitleVision worker, Chromium and SQLite.

## Packaged test evidence

Two consecutive end-to-end runs passed in separate disposable profiles. Both recorded exactly three authorized simulated submissions for three distinct products. The Windows lifecycle, connection recovery, stalled-engine shutdown and alternate queue navigation checks also passed. All 58 packaged copies of ETA files matched their sources, and the simulated site was absent from the pilot.

The offline end-to-end test copies the unpacked build into a temporary directory. Only the copied worker loads the synthetic site. It uses fixture credentials and intercepts portal requests before navigation. The installed application and the original unpacked executable are unchanged. The test records each simulated Add independently of app History.

| Exercise | Required observation |
| --- | --- |
| Enable a Ground schedule and close to the tray | A read-only scan finishes with zero submissions while the ETA view is hidden. |
| Edit a Ground comment and time, approve, switch to SLA Status and hide the window | Exactly one reminder appears for the correct product at 2:30 PM Eastern with the reviewed text. The task queue also confirms it. |
| Export an Online workbook, upload a damaged file and replace it with a corrected workbook | The invalid upload prevents approval. The corrected comment appears in the review before submission. |
| Lose the browser tab after the Online save | A new order read and a queue read confirm the original save without repeating Add. Earlier reminders remain present. |
| Reimport History and restart | The import adds zero duplicates. Two confirmed records and the selected schedule survive restart. |
| Terminate the worker after the third simulated save | The replacement worker reports one unresolved attempt. **Check saved result** restores the authenticated session, confirms the receipt and closes the run. Three approved products result in exactly three Add requests. |

The Windows release workflow runs the packaged scenario in `desktop/eta-smoke.cjs` and fails the build on a failed assertion. It also runs ordinary desktop lifecycle, connection recovery and shutdown tests. A local run does not attest to hosted CI, code signing or installer distribution.

## Checks still required on the target environment

1. Keep the production app unchanged. Use a separate pilot profile, a workspace backup and the original Pace JSON history. Confirm that historical and unresolved attempts reconcile before enabling any live writes.
2. Compare read-only Online and Ground previews against the same account and queue in Pace. Verify order count, task status, timer colors, full comments, Eastern date and product clock. Keep ClientReview excluded while the Partner/Manager mapping is unresolved.
3. Test a native Excel edit and reimport, including a stale workbook rejection. Run through a full scheduled interval with the app in the tray. Check sleep, wake, network loss and sign-in renewal on the intended machine.
4. With explicit authorization and designated test products, use a single writer. Approve one Ground update and one Online revision. Verify the exact comment, date, time, previous reminders, matching queue task and durable History. Stop on any mismatch or uncertain result. Reconcile through **Check saved result** without repeating the submission.
5. Require operator acceptance, a passing Windows build from the reviewed commit, confirmed distribution rights, and installation and rollback checks before publishing. Restoring a backup cannot undo a portal change.
