-- Federation outbox feed: every change to a message or reaction in an actively
-- shared channel queues an event for each remote it is shared with, whichever
-- code path made the change (RPC, webhooks, scheduled messages, imports).
--
-- Two transaction-local settings steer it:
--   openping.fed_origin = <remote id>  change came from that remote: don't
--                                       send it back (loop prevention)
--   openping.fed_skip   = 'on'         local-only change (retention purge)

CREATE FUNCTION federation_now_ms() RETURNS BIGINT AS $$
    SELECT (extract(epoch FROM clock_timestamp()) * 1000)::BIGINT
$$ LANGUAGE sql VOLATILE;

CREATE FUNCTION federation_enqueue(p_channel TEXT, p_kind TEXT, p_object TEXT) RETURNS void AS $$
DECLARE
    v_origin TEXT := nullif(current_setting('openping.fed_origin', true), '');
    v_now    BIGINT := federation_now_ms();
BEGIN
    IF coalesce(current_setting('openping.fed_skip', true), '') = 'on' THEN
        RETURN;
    END IF;
    INSERT INTO federation_outbox (event_id, remote_id, share_id, kind, object_id, created_at, next_attempt_at)
    SELECT replace(gen_random_uuid()::text, '-', ''), s.remote_id, s.id, p_kind, p_object, v_now, v_now
      FROM federation_shares s
      JOIN federation_remotes r ON r.id = s.remote_id
     WHERE s.local_channel_id = p_channel AND s.state = 'active' AND r.state = 'active'
       AND s.remote_id IS DISTINCT FROM v_origin;
END;
$$ LANGUAGE plpgsql;

-- The channel a message lives in (thread replies may only carry their root).
CREATE FUNCTION federation_message_channel(p_channel TEXT, p_parent TEXT) RETURNS TEXT AS $$
    SELECT coalesce(p_channel, (SELECT channel_id FROM messages WHERE id = p_parent))
$$ LANGUAGE sql STABLE;

CREATE FUNCTION federation_messages_trg() RETURNS trigger AS $$
DECLARE
    v_row messages;
    v_ch  TEXT;
BEGIN
    IF TG_OP = 'DELETE' THEN v_row := OLD; ELSE v_row := NEW; END IF;
    v_ch := federation_message_channel(v_row.channel_id, v_row.parent_message_id);
    -- DMs are never federated; fast exit for channels that aren't shared
    IF v_ch IS NULL OR NOT EXISTS (SELECT 1 FROM federation_shares WHERE local_channel_id = v_ch AND state = 'active') THEN
        RETURN NULL;
    END IF;
    IF TG_OP = 'DELETE' THEN
        -- the whole channel is being deleted here: a local decision, the
        -- remote keeps its copy (the share is ended separately)
        IF NOT EXISTS (SELECT 1 FROM channels WHERE id = v_ch) THEN
            RETURN NULL;
        END IF;
        PERFORM federation_enqueue(v_ch, 'message.delete', v_row.id);
    ELSIF TG_OP = 'INSERT' THEN
        PERFORM federation_enqueue(v_ch, 'message.create', v_row.id);
    ELSE
        PERFORM federation_enqueue(v_ch, 'message.update', v_row.id);
    END IF;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER federation_messages_ins_del AFTER INSERT OR DELETE ON messages
    FOR EACH ROW EXECUTE FUNCTION federation_messages_trg();
CREATE TRIGGER federation_messages_edit AFTER UPDATE OF body ON messages
    FOR EACH ROW WHEN (OLD.body IS DISTINCT FROM NEW.body) EXECUTE FUNCTION federation_messages_trg();

CREATE FUNCTION federation_reactions_trg() RETURNS trigger AS $$
DECLARE
    v_row reactions;
    v_ch  TEXT;
BEGIN
    IF TG_OP = 'DELETE' THEN v_row := OLD; ELSE v_row := NEW; END IF;
    -- message already gone (cascade): its own delete event covers this
    SELECT federation_message_channel(m.channel_id, m.parent_message_id) INTO v_ch FROM messages m WHERE m.id = v_row.message_id;
    IF v_ch IS NULL OR NOT EXISTS (SELECT 1 FROM federation_shares WHERE local_channel_id = v_ch AND state = 'active') THEN
        RETURN NULL;
    END IF;
    PERFORM federation_enqueue(v_ch, CASE WHEN TG_OP = 'DELETE' THEN 'reaction.remove' ELSE 'reaction.add' END, v_row.id);
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER federation_reactions AFTER INSERT OR DELETE ON reactions
    FOR EACH ROW EXECUTE FUNCTION federation_reactions_trg();
