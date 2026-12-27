-- Latest listings for each chain, exactly as the scanner uploads them.
CREATE TABLE chains (
  chain TEXT PRIMARY KEY,
  generated TEXT NOT NULL,
  body TEXT NOT NULL,
  stale_alerted INTEGER NOT NULL DEFAULT 0
);

-- When each film was last listed at each cinema. A pair that is new, or returns after a long gap,
-- goes into `pending`.
CREATE TABLE sightings (
  film_key TEXT NOT NULL,
  cinema_id TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  PRIMARY KEY (film_key, cinema_id)
) WITHOUT ROWID;

-- New re-runs waiting for the scheduled job to turn them into notifications.
CREATE TABLE pending (
  film_key TEXT NOT NULL,
  cinema_id TEXT NOT NULL,
  detail TEXT NOT NULL,
  queued_at TEXT NOT NULL,
  PRIMARY KEY (film_key, cinema_id)
) WITHOUT ROWID;

-- One row per browser. The push endpoint is an unguessable URL, so knowing it is what authorises
-- changing the row; there are no accounts.
CREATE TABLE subscriptions (
  id TEXT PRIMARY KEY,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  cinemas TEXT NOT NULL,
  genres TEXT NOT NULL,
  min_age INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
