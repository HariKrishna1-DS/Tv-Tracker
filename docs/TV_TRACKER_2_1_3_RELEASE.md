# Tv Tracker 2.1.3

Clarification Orders now shows the latest request for each order number. If two requests have the same Out Time, the latest In Time takes priority.

- The list puts the lowest remaining SLA first. Select **Include Completed Files** to see completed orders.
- Expand an order to see the request and its matching reply, including who wrote each comment and when. A new request stays unanswered until it receives its own reply.
- The dashboard, list and CSV export use the same latest request. The table has shorter headings and no separate Queue Date column.
- With Aiven sync enabled on the approved source PC, a successful **Check now** sends the latest request for each order, including completed orders and both available comments. Scheduled checks stay local.

To upgrade from 2.1.2, choose **Help → Check for updates** in Tv Tracker.
