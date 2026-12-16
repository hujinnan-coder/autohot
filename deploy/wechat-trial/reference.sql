BEGIN READ ONLY;
SET LOCAL statement_timeout='15s';
WITH candidates AS (
 SELECT subject,created_at,received_at,response->'data' posts
 FROM receipts
 WHERE service='dajiala' AND purpose='mp_history' AND cost>0
   AND subject IN ('mp-c2214cb9a8f6','mp-autocomm','mp-404551a1824a','mp-970ddb659adf','mp-latepost-auto')
   AND created_at > now()-interval '16 days'
)
SELECT json_build_array(subject, floor(extract(epoch FROM coalesce(received_at,created_at)))::bigint,
       (p->>'post_time')::bigint, p->>'title',
       substring(p->>'url' from '__biz=([^&]+)'), substring(p->>'url' from '[?&]mid=([0-9]+)'),
       substring(p->>'url' from '[?&]idx=([0-9]+)'), p->>'appmsgid', p->>'position')
FROM candidates CROSS JOIN LATERAL jsonb_array_elements(posts) p
WHERE (p->>'post_time')::bigint >= extract(epoch FROM now()-interval '16 days')
ORDER BY coalesce(received_at,created_at);
COMMIT;
