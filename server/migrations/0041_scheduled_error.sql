-- A scheduled message that could not be sent (channel archived, posting
-- turned off, ...) stays in the author's list with the reason instead of
-- disappearing; it is not retried until they reschedule or send it.
ALTER TABLE scheduled_messages ADD COLUMN error TEXT;
