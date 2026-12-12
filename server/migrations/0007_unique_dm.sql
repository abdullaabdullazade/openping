-- One DM per pair of members. Concurrent "open DM" requests could create two;
-- fold any duplicates into the oldest conversation, then forbid new ones.
CREATE TEMP TABLE dm_dupes AS
SELECT id AS dup, first_value(id) OVER w AS keep
FROM conversations
WINDOW w AS (PARTITION BY workspace_id, LEAST(member_one_id, member_two_id), GREATEST(member_one_id, member_two_id)
             ORDER BY created_at, id);
DELETE FROM dm_dupes WHERE dup = keep;

UPDATE messages m SET conversation_id = d.keep FROM dm_dupes d WHERE m.conversation_id = d.dup;
UPDATE scheduled_messages s SET conversation_id = d.keep FROM dm_dupes d WHERE s.conversation_id = d.dup;
UPDATE pins p SET conversation_id = d.keep FROM dm_dupes d WHERE p.conversation_id = d.dup;
DELETE FROM huddles h USING dm_dupes d WHERE h.conversation_id = d.dup;
DELETE FROM read_state r USING dm_dupes d WHERE r.target_id = d.dup;
DELETE FROM conversation_prefs c USING dm_dupes d WHERE c.target_id = d.dup;
DELETE FROM conversations c USING dm_dupes d WHERE c.id = d.dup;
DROP TABLE dm_dupes;

CREATE UNIQUE INDEX conversations_pair_uniq
  ON conversations (workspace_id, LEAST(member_one_id, member_two_id), GREATEST(member_one_id, member_two_id));
