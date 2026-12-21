-- The account's approval public key (docs/encryption.md §9.2): the Ed25519
-- key whose seed is HKDF-SHA256(AK, "xenonsync-approval-v1"). Approving a
-- sign-in or password reset needs a signature this key verifies. Set once at
-- registration; nothing replaces it. Existing rows keep NULL, and such an
-- account can no longer approve anything.
ALTER TABLE users ADD COLUMN approval_public_key TEXT;
