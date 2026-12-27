-- What huddles in this workspace may carry. Both off: no huddles at all.
ALTER TABLE workspaces ADD COLUMN huddle_audio BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE workspaces ADD COLUMN huddle_video BOOLEAN NOT NULL DEFAULT true;
