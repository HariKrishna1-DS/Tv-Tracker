# Tv Tracker 2.1.5 — Windows desktop

Tv Tracker is a local desktop workspace for TitleVision extraction, Google Sheets production tracking, saved captures, comparisons, and Power BI exports. Its Python and Node runtimes are bundled. No Render hosting or PostgreSQL service is required.

The current source version is **2.1.5**. Desktop and React package manifests and lockfiles use this version. See the release notes for [2.1.5](docs/TV_TRACKER_2_1_5_RELEASE.md), [2.1.4](docs/TV_TRACKER_2_1_4_RELEASE.md), [2.1.3](docs/TV_TRACKER_2_1_3_RELEASE.md), [2.1.2](docs/TV_TRACKER_2_1_2_RELEASE.md), [2.1.1](docs/TV_TRACKER_2_1_1_RELEASE.md), [2.1.0](docs/TV_TRACKER_2_1_0_RELEASE.md), [2.0.9](docs/TV_TRACKER_2_0_9_RELEASE.md), [2.0.8](docs/TV_TRACKER_2_0_8_RELEASE.md), [2.0.7](docs/TV_TRACKER_2_0_7_RELEASE.md), [2.0.6](docs/TV_TRACKER_2_0_6_RELEASE.md), [2.0.5](docs/TV_TRACKER_2_0_5_RELEASE.md), [2.0.4](docs/TV_TRACKER_2_0_4_RELEASE.md), [2.0.3](docs/TV_TRACKER_2_0_3_RELEASE.md), [2.0.2](docs/TV_TRACKER_2_0_2_RELEASE.md), [2.0.1](docs/TV_TRACKER_2_0_1_RELEASE.md), [1.0.23](docs/TV_TRACKER_1_0_23_RELEASE.md), [1.0.22](docs/TV_TRACKER_1_0_22_RELEASE.md), [1.0.21](docs/TV_TRACKER_1_0_21_RELEASE.md), [1.0.19](docs/TV_TRACKER_1_0_19_RELEASE.md), and [1.0.14](docs/TV_TRACKER_1_0_14_RELEASE.md), and the [changes since 1.0.10](docs/TV_TRACKER_1_0_11_RELEASE.md). Tracker SLA Status uses one selected saved preview. Its dropdown updates the summary, cards, chart, Excel download and SLA tab in Google Sheets while preserving that tab's formatting.

Version 1.0.10 includes the complete working local application: manual SLA statuses and orders, order search, column filters, full ETA comments and arrival dates, imported-report date selection, completion normalization, and the current capacity calculations. Version 1.0.9 omitted these local changes.

## Desktop branch

**`tv-tracker-app`** is the desktop release branch. The desktop source is also available on `main`. This application branch was previously named `tv-tracker-online`.

```powershell
git fetch origin
git switch tv-tracker-app
git pull --ff-only origin tv-tracker-app
```

The 2.1.0 integration incorporates upstream `db0c274` plus the existing desktop implementation. See [analysis, mapping, changes and validation](docs/DESKTOP_UPSTREAM_ALIGNMENT.md).

## Install and connect

Install the Windows `.exe` from the [latest published release](https://github.com/HariKrishna1-DS/Tv-Tracker/releases/latest), or extract its portable ZIP and open **Tv Tracker.exe**. To extract a queue, save your TitleVision username and password in **Connections & settings** (Ctrl+,), then select **Extract Queue**. Captures are saved locally. For optional Google Sheets sync, add the spreadsheet URL and service-account JSON key, then share that spreadsheet with the service-account email as Editor.

The app includes a single native window, system tray, encrypted credentials, an authenticated loopback engine, dated offline reports, backup/restore, and keyboard quick actions. Internet is required for extraction and Sheets sync. Saved captures and cached production reports remain available offline. Schedules need the app running and the computer awake.

The rename preserves the previous DataTrace Studio profile and installer identity for upgrades.

## Current workflow

- **Data sheets:** combined production trackers, individual trackers, and Status Report. Live production values come from Google Sheets.
- **Saved captures:** immutable imported/extracted queues, available locally with raw Excel and filtered CSV downloads.
- **Daily Orders / Monthly Orders:** retained production orders with period navigation, status tables, and labeled charts. Daily metric cards jump to their order tables. Chart filters, status breakdown, and the custom chart start open.
- **Import Excel report:** every workbook row remains a separate occurrence, including repeated Order Numbers. Each occurrence retains its own product, status, received date and Out Time. Received dates use Date first, then In-Time. Older saved imports recover retained source occurrences with a safety backup.
- **Capacity Report:** use **Production Report** at the top to compare a production workbook against a saved SLA preview and review orders before updating Excel. The **Capacity** section below shows workload, daily and monthly totals, and PR Excel downloads. It uses the workbook path saved in SLA Status in Tracker mode and the imported Excel files in Import Excel mode. Saturday and Sunday receipts and completions count on the preceding Friday. Completed and Delivered rows require a valid Out Time.
- **Selected daily date in Sheets:** clicking a Daily Orders date highlights it in **Daily Status Report** and applies a basic filter to **All Products**, showing that day's received orders. Selecting another date replaces the shared All Products filter for everyone viewing that spreadsheet.
- **Sync activity:** local sync receipt, missing-order and ambiguity review. Cloud audit tabs are not required.
- **Changes:** compare saved captures by trimmed, case-insensitive Order Number and export the comparison for Power BI.
- **Export:** `Production_data.xlsx` with consistent status colors; confirms shortened Excel tab names before downloading.

Stable tracker names replace the shipped September-only defaults; custom names remain supported. The upstream baseline workbooks are bundled and missing baseline orders are added during sync. Since 2.5.3, disappearance between valid saved queues marks completion at the first missing preview timestamp, with cancelled/suspended exceptions and manual timestamp preservation. See the [completion, SLA and monthly schema rules](docs/TV_TRACKER_2_5_3_RELEASE.md). Manual tracker columns are preserved except Comments, Assignee and iAssignee, which the upstream rules intentionally clear. Raw captures preserve original values.

Extracted queues are saved locally. To publish your captures after connecting Google Sheets, turn on **Sheet Sync** and choose **Sync to Sheets**. A failed write gets bounded retries, and the capture remains saved for retry. Newer captures wait behind unresolved older failures. Google Sheets is authoritative for tracker production data. SQLite stores the imported Excel report source, report settings, and change history. Failed report publication leaves the imported files available locally for retry.

## Build, test, and contribute

- [Desktop install, configuration, backup, and build guide](docs/DESKTOP_GUIDE.md)
- [Validation record and release limits](docs/DESKTOP_VALIDATION.md)
- [Architecture](PROJECT_ARCHITECTURE.md)
- [Upstream production rules](docs/TV_Search_Sync_Prompt.md)
- [Optional legacy browser/Streamlit development](docs/LEGACY_WEB_README.md)

Build with `desktop/build.ps1`. Installer and portable output go to `release/<version>/`. Run `python make_bundle.py` to create the matching source ZIP with a SHA-256 source manifest. Dependencies are recorded in lockfiles; 2.2.0 added electron-updater for Windows releases.

For a contribution, branch from `tv-tracker-app`, make a focused change, run the relevant Python, desktop-settings and Playwright suites, and open a pull request targeting `tv-tracker-app`. Keep credentials, captures, runtime data, and generated release files out of commits. The baseline XLSX files already supplied by upstream are required application inputs and are included in packages/source bundles.

## Tv Tracker desktop updates

Use **Download version** in the toolbar or **Connections & settings → Updates**. The installed app checks for published releases, but downloads start only when you click **Download**. After downloading, choose **Install & open** to install and launch the new version. Closing the app does not install an update. See [setup and release instructions](docs/DESKTOP_UPDATES.md). Users moving from a 2.x installation to a 1.0.x version need a manual installer upgrade because the updater prevents downgrades.
