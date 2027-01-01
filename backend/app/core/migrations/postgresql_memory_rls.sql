-- PostgreSQL defense-in-depth policies for event-primary deployments.
-- The runtime role MUST NOT own these tables and must set the transaction-local
-- app.tenant_id/app.workspace_id/app.user_id values before accessing them.

DO $policy$
DECLARE rel text;
BEGIN
  FOREACH rel IN ARRAY ARRAY['memory_guards','memory_slots','memory_decisions','memory_dependencies','memory_issues','memory_choices'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', rel);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', rel);
    EXECUTE format('DROP POLICY IF EXISTS memory_owner ON %I', rel);
    EXECUTE format('CREATE POLICY memory_owner ON %I USING (
      tenant_id = current_setting(''app.tenant_id'', true) AND
      workspace_id = current_setting(''app.workspace_id'', true) AND
      (subject_user_id = current_setting(''app.user_id'', true) OR
        (subject_user_id = ''@workspace'' AND current_setting(''app.user_id'', true) <> '''')))', rel);
  END LOOP;
END $policy$;

ALTER TABLE memory_streams ENABLE ROW LEVEL SECURITY;
ALTER TABLE memory_streams FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS memory_stream_scope ON memory_streams;
CREATE POLICY memory_stream_scope ON memory_streams
USING (
  tenant_id = current_setting('app.tenant_id', true)
  AND (
    workspace_id IS NULL
    OR workspace_id = current_setting('app.workspace_id', true)
  )
  AND (
    subject_user_id IS NULL
    OR subject_user_id = current_setting('app.user_id', true)
  )
)
WITH CHECK (
  tenant_id = current_setting('app.tenant_id', true)
  AND (
    workspace_id IS NULL
    OR workspace_id = current_setting('app.workspace_id', true)
  )
  AND (
    subject_user_id IS NULL
    OR subject_user_id = current_setting('app.user_id', true)
  )
);

ALTER TABLE memory_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE memory_events FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS memory_event_scope ON memory_events;
CREATE POLICY memory_event_scope ON memory_events
USING (
  tenant_id = current_setting('app.tenant_id', true)
  AND (
    workspace_id IS NULL
    OR workspace_id = current_setting('app.workspace_id', true)
  )
  AND (
    subject_user_id IS NULL
    OR subject_user_id = current_setting('app.user_id', true)
  )
)
WITH CHECK (
  tenant_id = current_setting('app.tenant_id', true)
  AND (
    workspace_id IS NULL
    OR workspace_id = current_setting('app.workspace_id', true)
  )
  AND (
    subject_user_id IS NULL
    OR subject_user_id = current_setting('app.user_id', true)
  )
);
