-- When the recording actually started writing (egress active). Video
-- recordings need ~10-20 s to start a headless browser; until then the huddle
-- shows "Starting recording…" and the duration counts from here.
ALTER TABLE huddle_recordings ADD COLUMN live_at BIGINT;
