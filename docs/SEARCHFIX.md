# SearchFix in Tv Tracker

## Start a review

1. Quit any older copy with **Workspace → Quit Tv Tracker**, including the tray app. Extract the preview to a separate folder and launch **Tv Tracker.exe**. Use the same Windows user and TitleVision login to see your existing history.
2. In **Connections & settings**, save the TitleVision login and select All Active and Available Tasks (qid 23656). Chrome is preferred. The automation uses an isolated session.
3. Open **SearchFix → Add Gemini key**. **Get Gemini API key** opens [Google AI Studio](https://aistudio.google.com/api-keys). Save the complete key once. A blank replacement field keeps the existing key. The app never displays the stored key. If Gemini rejects it, check project access or save a replacement, then choose **Resume**.
4. **Auto trigger** can run a check at launch and again after each run ends. Choose 1 to 1,440 minutes. The default is 15 minutes with Headless on for a previously configured key. Turning off automatic checks also disables startup checks. Use **Check now** without a key, or **Start analysis** with a key. The app must be open or running in the tray to check. A full exit stops the timer.
5. Turn **Headless** off before starting a run to see the browser or complete an interactive login. Changing the mode applies to the next browser session. The app processes one order at a time. **Pause** suspends automatic checks until you resume, start a new check, or re-enable the trigger.
6. The sidebar counts new orders until you view SearchFix. The latest check shows the total and new counts. **All orders** searches the local history across runs. Select a run to inspect its original queue. The table displays the TitleVision arrival value as supplied. When missing, **First seen** uses the earliest local scan time in IST, approximated by the run start for older records. Orders that leave the queue between scans cannot be counted.
7. Later scans skip completed public order IDs, including Needs review, even after restart. Unfinished orders still in the queue can continue. Use **Resume** for a specific interrupted list. A row without a verified overview link is flagged for review. The app never follows a task claim link.
8. Open a completed order to check the comment, reasoning, evidence and suggested draft. Verify before acting. SearchFix does not post decisions or comments. If the Typed Report is missing from attachments, SearchFix checks Tasks and the Typing Module, looks for Preview Output and can read loaded report text if the download fails. An unavailable report requires review. Typing Assistant text is a separate source.

## Read order comments

During a queue check, SearchFix reads the visible TitleVision comments for each order with a verified overview link, including orders with a saved assessment. Click the **Comments** column to open the captured text, authors and TitleVision timestamps. SearchFix saves comments locally in the encrypted account history. Reading and displaying them uses zero Gemini requests.

For older results, the previous assessment's chosen comment is available when it was saved. A successful check of the active order or a restart through its saved link captures the visible thread. System rows already visible in TitleVision are included in the thread.

## Run a fresh analysis

**Start analysis** and automatic checks skip saved results. Opening a row only displays its saved assessment. The **Saved** timestamp shows when the assessment finished, separately from the order's arrival time.

- For a single order, open its row and choose **Restart analysis**, or use the circular arrow at the right of the row. Confirm **Restart 1 order**. This works for any completed status with a verified order link, including older runs.
- For a group, filter **All orders** by status or search text, or select a run. Choose **Restart analysis** beside **Start analysis**, select **Saved results**, check the count, and confirm. This includes all matching saved orders with links, even beyond the rows currently displayed. SearchFix signs in and opens those orders directly without refreshing the queue.
- To rescan TitleVision, choose **Restart analysis** and **All active orders**. This analyzes every active SearchFix order once, including previously checked orders. Table filters apply only to **Saved results**.

Restarts read current online evidence and request fresh Gemini answers. They use your existing request limits. If paused, choose **Resume** to keep completed work from that run. Earlier assessments remain in **Run history**. A restart cannot grant access to blocked documents and does not reuse a manually selected file.

## Recheck an incomplete assessment

Open the latest **Needs review** result in **All orders**. **Recheck this order** reads only that saved order again. It retains the previous assessment under **Run history** and reuses matching cached analysis steps. Normal automatic scans continue to skip completed order IDs.

SearchFix reads the order's primary Attachment Manager list even when Chrome has not laid out the background table. It verifies file links, chooses relevant sources and prefers a matching attached Typed Report. If unavailable it looks for the report through Tasks and the Typing Module. It does not click task actions, claim orders or use an access-denied page as evidence.

If the portal blocks the Typing Module or an authorized report is otherwise missing, choose **Recheck with local Typed Report** on the affected result. Select the matching PDF, DOCX or DOC and confirm the order number. Use only a report approved for Gemini. SearchFix reads this file for one order without changing it or posting it to TitleVision. The report path is not saved. If you pause and resume this recheck, select the file again. You can also request report access from the TitleVision administrator.

When an essential source cannot be replaced by evidence in a bundle, the affected issue is marked for review before file analysis. Separate issues with adequate sources continue. The comment analysis step may still use Gemini.

## Typing Assistant

SearchFix looks for a text attachment before opening Typing Assistant. When it opens TA it checks the order and form, reads the content and uses **Save and Close** before continuing. It waits for the tab to close, even when the form is empty or a pause was requested. It does not edit the form. Do not type in the automation window or manually close a TA tab.

If the form changes, the page cannot be verified or the site fails to close it, the run pauses. In visible mode check the indicated order and use Save and Close. In hidden mode use **Retry Save and Close** to retry the verified unchanged form. If that fails, verify release in TitleVision with your team before using **I verified release**. Closing a tab alone cannot establish that the server released the lock.

## Quota and data handling

- [Gemini 3.5 Flash-Lite](https://ai.google.dev/gemini-api/docs/models/gemini-3.5-flash-lite) is the only model. The app sends recent comments with authors, filenames, selected document text or PDF pages, and findings directly to Google. The extension's hosted server is not used.
- [Google's terms](https://ai.google.dev/gemini-api/terms) prohibit submitting confidential, personal or sensitive information to unpaid services. Use synthetic or approved non-sensitive data for free-tier tests. For real title documents, obtain an approved project and data-handling arrangement first. This feature does not redact documents.
- Queue discovery and local search make no Gemini calls. Rate controls run automatically. Defaults are local settings of 5 RPM, 150,000 input TPM and 100 RPD. The app normally uses 80% of those numbers, with a minimum of one. Confirm the actual [Google AI Studio limits](https://aistudio.google.com/rate-limit) for your project. Local usage is shared across SearchFix logins in this Windows profile. It cannot see other computers or other applications. A local budget cannot guarantee free service or prevent all provider throttling.
- Each request reserves capacity before sending. Text is budgeted conservatively by UTF-8 size. PDF requests use a token count with headroom. Count calls and retries also consume local request slots. Minute limits wait automatically. Persistent throttling, key errors and the daily limit pause the run. Resume after resolving the issue or after [midnight Pacific time](https://ai.google.dev/gemini-api/docs/rate-limits) for the daily reset.
- Completed assessments and successful model steps are saved locally. Identical requests for the same order can reuse a saved response. Closing to tray leaves the worker running. For a full exit use Pause, wait for TA cleanup, then quit. The app cannot analyze while fully closed.
- Windows protects the encryption key. Account-specific data, model responses, settings and run records are stored under the SearchFix folder in the DataTrace Studio Windows profile. Source documents are processed in memory. Results can contain personal data including excerpts. The existing tracker backup does not include the separate SearchFix store. Removing an API key leaves history intact.

## Implementation and tests

The SearchFix source under `desktop/extractor/searchfix` adapts the supplied AI-SearchFix extension readers, prompts, issue taxonomy, evidence selection and decision rules. A dedicated child process uses Puppeteer and a private browser session. The desktop IPC entry point is `desktop/searchfix.cjs`. The dashboard is `gsheet_dashboard/frontend/src/SearchFix.jsx`. The integration leaves the Python engine, existing queue extractor, saved captures, SLA classifications, report calculations and Sheets sync code unchanged.

Use the repository desktop build script for packaging. The following additional checks use synthetic fixtures.

- `npm --prefix desktop test` checks storage, worker resume, rate limits, the model boundary and evidence handling.
- `node --test desktop/searchfix-browser.cjs` checks portal sign-in, pagination, safe links, TA submission and changed forms in a browser with intercepted requests.
- The desktop Playwright configuration includes `searchfix.spec.js`.
- With DESKTOP_EXE pointing to the local packaged executable, `node desktop/searchfix-smoke.cjs` checks encrypted settings, automatic headless startup after a full restart and a safe pause before portal navigation.

Before deploying, test on an approved non-sensitive order with the actual account and key. Confirm the live sign-in redirect, queue page count, TA release, returned citations, and the project's quota usage. TitleVision markup, model accuracy and live permissions cannot be validated by the synthetic tests.
