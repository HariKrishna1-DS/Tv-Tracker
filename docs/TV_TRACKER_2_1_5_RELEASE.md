# TV Tracker 2.1.5

## Connect and view orders

In **Clarification Orders → Connect Aiven**, enter
the restricted `tv_live_worker` password for the `tv_tracker_live` database.
Select **Enable sync**. Previously connected PCs reuse their saved credentials.

**All orders** opens with the latest clarification for every saved order number,
including completed and undated orders. No check is needed to see the shared
history. Use the period filters to narrow the list or **Show local orders** to
see only this PC’s checks.

## Share updates

A TitleVision login is required to run checks. After a successful manual
**Check now**, the app merges local results with the shared list. It keeps one
entry per order number with the latest Out Time and its matching In Time
and comments. A new request never inherits an older reply. Other users see
updates when they open Clarification Orders or at the next 30-second refresh
while that screen is open. Scheduled TitleVision checks stay local.

## Access and setup

The worker password grants read and update access to all clarification orders
without individual approval. Anyone with the password can connect, even if
a previous version blocked their profile. Rotate the password to end access
for someone who knows it. Existing team records and SearchFix permissions
are unchanged. Windows stores the encrypted password separately for each
TitleVision login. If you add a login after connecting, reconnect once.

For databases upgrading from 2.1.4, the database owner runs
[the 2.1.5 migration](https://github.com/HariKrishna1-DS/Tv-Tracker/blob/v2.1.5/pilot/worker/clarifications-2.1.5.sql) once in
`tv_tracker_live`. It relies on the existing 2.1.4 order merge trigger.
New team databases include both migrations. To disable the new endpoint, the
owner can revoke execute on `public.tv_shared_clarifications(jsonb,bigint)`
from `tv_live_worker`. This stops 2.1.5 sharing without changing saved orders.
