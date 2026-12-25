-- Links one of an account's devices sent to another (docs/protocol.md §12.5),
-- as PostgreSQL's migrations/0005_sent_links.sql has them.
CREATE TABLE sent_links (
    target_device_id BLOB NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    id BLOB NOT NULL,
    sender_device_id BLOB NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    envelope TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f+00:00','now')),
    expires_at TEXT NOT NULL,
    PRIMARY KEY (target_device_id, id)
) STRICT;

CREATE INDEX idx_sent_links_sender ON sent_links(sender_device_id);
CREATE INDEX idx_sent_links_expires_at ON sent_links(expires_at);
