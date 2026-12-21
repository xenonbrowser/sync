-- The account's approval public key (docs/encryption.md §9.2), as
-- PostgreSQL's migrations/0004_approval_public_key.sql has it.
--
-- Set once at registration; nothing replaces it. Existing rows keep NULL,
-- and such an account can no longer approve anything.
ALTER TABLE users ADD COLUMN approval_public_key TEXT;
