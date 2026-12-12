-- Audit log: which workspace an entry belongs to and where the request came
-- from, so admins can review their workspace (Slack Enterprise "Audit logs").
ALTER TABLE audit_log ADD COLUMN workspace_id TEXT, ADD COLUMN ip TEXT;
CREATE INDEX audit_log_ws_at_idx ON audit_log(workspace_id, at DESC);
CREATE INDEX audit_log_user_at_idx ON audit_log(user_id, at DESC);

-- Append-only: entries can't be edited or deleted from the application.
CREATE FUNCTION audit_log_append_only() RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION 'audit_log is append-only';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER audit_log_no_update BEFORE UPDATE OR DELETE ON audit_log
    FOR EACH ROW EXECUTE FUNCTION audit_log_append_only();
