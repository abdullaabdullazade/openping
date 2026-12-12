-- Slack "Do not disturb" schedule: every day from start to end (local time).
-- Minutes after local midnight; tz_offset = the browser's getTimezoneOffset()
-- (UTC minus local, in minutes) when the schedule was saved.
CREATE TABLE dnd_schedule (
    user_id   TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    start_min INT NOT NULL CHECK (start_min BETWEEN 0 AND 1439),
    end_min   INT NOT NULL CHECK (end_min BETWEEN 0 AND 1439),
    tz_offset INT NOT NULL
);
