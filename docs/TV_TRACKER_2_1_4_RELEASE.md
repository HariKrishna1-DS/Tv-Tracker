# TV Tracker 2.1.4

Approved Windows users can now sync clarification orders to Aiven after each
successful manual **Check now**. Scheduled checks stay local.

## Connect a new user

1. On the new user's PC, [copy the public team ID](https://github.com/HariKrishna1-DS/Tv-Tracker/blob/v2.1.4/docs/Aiven-setup-2.1.4/01-team-id.png).
2. On the administrator's PC, [verify and approve the user](https://github.com/HariKrishna1-DS/Tv-Tracker/blob/v2.1.4/docs/Aiven-setup-2.1.4/02-approval.png).
3. On the new user's PC, [enable sync and run Check now](https://github.com/HariKrishna1-DS/Tv-Tracker/blob/v2.1.4/docs/Aiven-setup-2.1.4/03-enable-sync.png).

See the [team setup guide](https://github.com/HariKrishna1-DS/Tv-Tracker/blob/v2.1.4/gsheet_dashboard/README.md#sync-clarification-orders-to-aiven-from-the-windows-desktop)
for connection and retry steps.

## Shared orders

Aiven merges concurrent checks and keeps one row per order number, ignoring
case and surrounding spaces. Latest Out Time wins, followed by latest In Time,
completion time and check time. A smaller upload preserves other users' orders.
The Aiven status shows the merged count. Each desktop's table still shows its
own saved orders and filters.

The Out Time comment and matching In Time reply can come from different checks
of the same request. An unanswered request never inherits an earlier reply.
Missing source comments remain empty until a check supplies them.

## Database setup

For an existing installation, the database owner runs
[the migration](https://github.com/HariKrishna1-DS/Tv-Tracker/blob/v2.1.4/pilot/worker/clarifications-2.1.4.sql) once in
`tv_tracker_live` before enabling 2.1.4 clients. New databases created through
the team setup include this update. Existing team approvals remain valid.
Upgrade all contributing PCs to 2.1.4 so they can verify the combined order list.
SearchFix publishing and reviews retain their existing permissions.
