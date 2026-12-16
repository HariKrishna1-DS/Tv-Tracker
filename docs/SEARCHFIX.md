# SearchFix user guide

SearchFix checks the active TitleVision queue, captures order comments, and analyzes each outstanding SearchFix order. Use the order details to review the result and use the export controls to save a local report.

## 1. Open the preview and set up your connections

1. Close the previous TV Tracker with **Workspace → Quit Tv Tracker** or **Quit** from its system-tray menu. Open the new portable preview. Use the same Windows account and TitleVision login to see your saved history and queue.
2. Open **Workspace → Connections & settings**. Save your TitleVision sign-in and use your team's **All Active and Available Tasks** queue. Chrome is the preferred browser for the background check.
3. Open **SearchFix → Add Gemini key** or **Gemini settings**. **Get Gemini API key** opens [Google AI Studio](https://aistudio.google.com/api-keys).
4. Paste a key from an approved project and click **Save key**. To replace it, paste the new key in the same field and save it. Both Gemini models use the last key you saved. **Remove key** leaves the queue and history available for browsing.

Analysis sends recent comments, filenames, and selected document content to Google. Use a project approved for your order data. The stored key stays masked, and the show button applies to the value you are currently entering.

## 2. Check and analyze the queue

- **Start analysis** refreshes TitleVision and processes active orders without a saved assessment, including orders already marked **Queued**. It can also retry an eligible active **Needs review** order once.
- **Check now** appears when there is no saved key. It refreshes the queue and captures comments so the orders are available for analysis after you save a key.
- **Auto trigger** lets you choose an interval. With automatic checks on, SearchFix checks at startup and schedules another check after each run finishes. Keep TV Tracker open or running in the system tray. SearchFix opens its Chrome window minimized.
- **Pause** stops the run at a safe point. **Resume** picks up the unfinished orders in that run and reuses matching completed steps. If the main view has moved to a newer scan, find the paused run under **Run history**.
- When an active order is waiting and automatic checks are on, saving a replacement key schedules a fresh check. With automatic checks off, use **Start analysis** when you are ready.

The latest check shows how many active orders were found and how many were seen for the first time. **0 new** means the orders were already known. A known order can still be **Queued** and waiting for analysis.

## 3. Read the table and review the result

| Status | What it means |
| --- | --- |
| Queued | SearchFix has recorded the order and is waiting to analyze it. |
| Analyzing | The current run is working on the order. |
| Accepted | The assessment supports the requested change or reported issue, or the saved manual review accepted it. |
| Disputed | The assessment disputes the reported issue, or the saved manual review disputed it. |
| Needs review | Someone needs to check the available information before deciding. Open the assessment for the reason. |
| Ignored | The selected comment was classified as internal or otherwise outside the analysis scope. |

- **Active in TitleVision** is based on the last successful queue check. **Not in last queue check** marks saved orders that were absent from that scan.
- **Today**, **Yesterday**, and **Choose date** filter by **First seen** in India Standard Time. **Arrival** shows the timestamp supplied by TitleVision. Use **All dates** to search older saved orders.
- Click a completed **order number** to see the verdict and its reason. Open **Supporting details** for issue-by-issue findings, citations, model history, and any suggested wording. Click **Comments** for the captured thread with authors and timestamps.
- Click **Edit status** to save an **Accepted** or **Disputed** manual review and an optional note. The review applies to that assessment. A later restart can produce a fresh status, and earlier reviews remain in history.
- Verify the evidence before using a result or copying a suggested comment. Review decisions are stored locally. Posting a comment or updating an order in TitleVision is a separate manual action.

## 4. Recheck or restart an order

- For a latest **Needs review** result, open the order and choose **Recheck this order**. A recheck can reuse matching cached steps.
- If a Typed Report is missing or access is refused, choose **Recheck with local Typed Report** when shown. Select the matching PDF, DOCX, or DOC and confirm the order number. Use a file approved for Gemini. A paused local-file recheck requires selecting the file again.
- For a fresh assessment of one order, use the circular arrow at the end of its row or **Restart analysis** inside its details.
- For several orders, use the main **Restart analysis** button and choose **All active orders** or **Saved results**. The latter applies to the results matching your current view and filters. Restart reads current evidence and requests fresh analysis. The earlier assessment stays in **Run history**.

SearchFix checks attachments before trying to retrieve a missing Typed Report through the Typing Module. If it opens Typing Assistant, it uses **Save and Close** on the unchanged form to release the lock. If SearchFix reports an unconfirmed release, use **Retry Save and Close** as offered, or verify release in TitleVision before choosing **I verified release**.

## 5. Export the data you see

1. Choose the order view or run, then apply any search or status filters.
2. Select **Excel (.xlsx)**, **Word (.docx)**, or **Text (.txt)**.
3. Click **Export (N)**. The number includes every matching order, even beyond **Show more**.

| Table | Contents |
| --- | --- |
| Summary | Selection total and counts by first-seen date in IST. |
| Orders | One row per order with first-seen and arrival times, location, queue presence, status, issue types, and the reason or review note. |
| Findings | Counts of accepted, disputed, and needs-review orders by issue type. An order counts once per issue type. |

Excel puts the tables on separate sheets. Word and text put the same tables in a single report. Full comment threads, evidence, and review history are available in the app. Exporting uses the saved local data.

## 6. Understand Gemini and recover a paused run

SearchFix uses Gemini 3.5 Flash-Lite for comments, documents, and verdicts. If the model is unavailable after retries, the run pauses. **Resume** reuses matching completed Flash-Lite steps. Older completed assessments and their original model records remain in history.

| What you see | What to do |
| --- | --- |
| Orders awaiting analysis | Read the reason in the progress banner. Save a usable key if requested, or continue after the quota hold ends. |
| Waiting for Gemini quota | A daily local allowance or a Google project limit can pause analysis. Daily quotas reset at midnight Pacific time. Check your [Gemini project limits](https://aistudio.google.com/rate-limit) for the current project. |
| Gemini key or access error | Check the key and its Google Cloud project access, or save a valid replacement, then use **Start analysis** or **Resume**. |
| TitleVision sign-in problem | Check your saved TitleVision settings. Restore the SearchFix Chrome window if a sign-in prompt needs your input. |
| Gemini service or connection interruption | Once service or connectivity is restored, use **Resume** to continue the saved work. |

SearchFix records local usage separately for each saved key. This update starts fresh local counters because the older shared counter did not identify the key. Google enforces Gemini limits at the project level, so two keys attached to the same project share its Google quota. [Google’s Gemini rate limits](https://aistudio.google.com/docs/rate-limits)

## 7. Test the updated preview

1. Open the preview using your existing Windows and TitleVision profile. Open **Gemini settings** and confirm the key controls appear before the collapsed model details.
2. Find an active **Queued** order. Click **Start analysis**, or open its paused run and click **Resume**. Verify the status changes to **Analyzing** and then to a saved result, or that the banner explains any hold.
3. Open the result and check **Reason**. For a new run, **Supporting details → Gemini models used** shows Gemini 3.5 Flash-Lite for each model stage it completed.
4. Apply a filter and export. Compare **Export (N)** with the **Selection total** and count the rows in **Orders**. Check the status and reason on a reviewed order and the counts in **Findings**.

## Local history and support

SearchFix stores settings, saved responses, and run history encrypted in the DataTrace Studio profile for the current Windows user. Use the same TitleVision login when switching previews. Closing to the tray keeps scheduled checks available. A full quit stops them. The tracker backup feature has a separate scope from the SearchFix vault.

The preview is tested with simulated TitleVision and Gemini responses. Live access, quota availability, and the accuracy of individual verdicts should be checked with an approved order.
