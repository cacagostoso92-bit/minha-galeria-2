CREATE TABLE IF NOT EXISTS gallery_albums (
  album_key TEXT PRIMARY KEY CHECK (char_length(album_key) BETWEEN 10 AND 306),
  label TEXT NOT NULL CHECK (char_length(label) BETWEEN 1 AND 150),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE gallery_albums ADD COLUMN IF NOT EXISTS share_url TEXT;
