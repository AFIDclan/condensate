-- A game's store screenshots: a JSON array of image ids, in display order.
ALTER TABLE games ADD COLUMN screenshots TEXT NOT NULL DEFAULT '[]';
