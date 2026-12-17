BEGIN READ ONLY;
SET LOCAL statement_timeout='30s';
SELECT json_build_array(subject, floor(extract(epoch FROM coalesce(received_at,created_at)))::bigint,
  cost, currency, status, (SELECT json_agg(json_build_array(p->>'post_time',p->>'title',p->>'url',p->>'appmsgid',p->>'position'))
   FROM jsonb_array_elements(CASE WHEN jsonb_typeof(response->'data')='array' THEN response->'data' ELSE '[]' END) p))
FROM receipts
WHERE service='dajiala' AND purpose='mp_history'
  AND subject IN ('mp-c2214cb9a8f6','mp-autocomm','mp-404551a1824a','mp-970ddb659adf','mp-latepost-auto')
  AND created_at >= to_timestamp(:'trial_start'::bigint)
  AND created_at < to_timestamp(:'trial_start'::bigint) + interval '15 days'
ORDER BY coalesce(received_at,created_at);
COMMIT;
