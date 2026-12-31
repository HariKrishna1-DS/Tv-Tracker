-- TV Tracker 2.1.8 | Aiven SQL editor | Select database tv_tracker_live
-- Read-only. Select all and Run for three result tabs.
-- To check one order, replace NULL below with its quoted number, e.g. 'ORDER-1'.

-- 1. A blank count means there is no saved list. Zero means a saved list is empty.
SELECT synced AT TIME ZONE 'Asia/Kolkata' AS last_publish_ist,
       jsonb_array_length(queue->'rows') AS clarification_cycles,
       CASE WHEN queue IS NOT NULL THEN
         (SELECT count(DISTINCT c->>'number')
          FROM jsonb_array_elements(queue->'rows') c
          WHERE c->'active' = 'true'::jsonb)
       END AS active_clarification_orders,
       jsonb_array_length(searchfix->'rows') AS searchfix_rows
FROM tv_live.workspace;

-- 2. Clarification Orders. Latest request per order. Times are US Eastern.
WITH filter AS (SELECT NULL::text AS order_number)
SELECT c->>'number' AS order_number, c->>'product' AS product,
       c->>'cycleId' AS cycle_id, c->>'active' AS active,
       to_timestamp((c->>'arrival')::double precision / 1000) AT TIME ZONE 'America/New_York' AS arrival_et,
       to_timestamp((c->>'sla')::double precision / 1000) AT TIME ZONE 'America/New_York' AS sla_nb_et,
       to_timestamp((c->>'out')::double precision / 1000) AT TIME ZONE 'America/New_York' AS out_et,
       to_timestamp((c->>'received')::double precision / 1000) AT TIME ZONE 'America/New_York' AS in_et,
       to_timestamp((c->>'completed')::double precision / 1000) AT TIME ZONE 'America/New_York' AS completed_et,
       c->>'receiptStatus' AS receipt_status, c->>'completionStatus' AS completion_status,
       c->>'reason' AS reason, c#>>'{firstComment,text}' AS first_comment,
       c#>>'{replyComment,text}' AS reply_comment,
       c#>>'{firstComment,user}' AS out_comment_user,
       c#>>'{firstComment,timestamp}' AS out_comment_time,
       c#>>'{replyComment,user}' AS in_comment_user,
       c#>>'{replyComment,timestamp}' AS in_comment_time
FROM tv_live.workspace w
CROSS JOIN LATERAL jsonb_array_elements(w.queue->'rows') c
CROSS JOIN filter f
WHERE f.order_number IS NULL OR c->>'number' = f.order_number
ORDER BY out_et DESC NULLS LAST, order_number;

-- 3. SearchFix. Include any later team review in the displayed status.
WITH filter AS (SELECT NULL::text AS order_number)
SELECT s->>'number' AS order_number, s->>'category' AS category,
       coalesce(r.decision, s->>'status') AS current_status,
       s->>'finding' AS finding, r.note AS team_review,
       s->>'runId' AS run_id, s->>'index' AS assessment_index
FROM tv_live.workspace w
CROSS JOIN LATERAL jsonb_array_elements(w.searchfix->'rows') s
CROSS JOIN filter f
LEFT JOIN tv_live.reviews r ON r.assessment =
       jsonb_build_array(s->'runId',s->'index',s->'id',s->'number')
WHERE f.order_number IS NULL OR s->>'number' = f.order_number
ORDER BY order_number, run_id, assessment_index;
