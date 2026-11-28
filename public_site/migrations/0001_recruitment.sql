CREATE TABLE applications (
 cloud_submission_id TEXT PRIMARY KEY NOT NULL,
 submission_key TEXT NOT NULL UNIQUE,
 payload TEXT NOT NULL CHECK(json_valid(payload)),
 cv_key TEXT, cv_sha256 TEXT,
 submitted_at TEXT NOT NULL,
 sync_status TEXT NOT NULL DEFAULT 'PENDING' CHECK(sync_status IN ('PENDING','SYNCED')),
 synced_at TEXT, sync_attempts INTEGER NOT NULL DEFAULT 0,
 CHECK ((cv_key IS NULL) = (cv_sha256 IS NULL))
);
CREATE INDEX pending_queue ON applications(sync_status,sync_attempts,submitted_at);
CREATE TABLE nonces(nonce TEXT PRIMARY KEY NOT NULL, expires INTEGER NOT NULL);
CREATE INDEX nonce_expiry ON nonces(expires);
