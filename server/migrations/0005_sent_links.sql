-- Links one of an account's devices sent to another (docs/protocol.md §12.5),
-- until the receiver acknowledges them or they expire. The envelope is
-- ciphertext: the address, its title and when it was sent are inside.
CREATE TABLE sent_links (
    target_device_id UUID NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    id UUID NOT NULL,
    sender_device_id UUID NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    envelope JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (target_device_id, id)
);

CREATE INDEX idx_sent_links_sender ON sent_links(sender_device_id);
CREATE INDEX idx_sent_links_expires_at ON sent_links(expires_at);
