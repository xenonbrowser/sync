-- Which browser a device descends from (docs/encryption.md §9.4).
--
-- A device created by approving a login-with-device request stores its
-- approver's root; a device connected with the password keeps NULL and is
-- its own root. Two approvals of one root count toward a password reset only
-- once both devices are established. No foreign key: revoking or deleting
-- the enrolling device must not turn its descendants into roots. Existing
-- rows keep NULL.
ALTER TABLE devices ADD COLUMN enrolled_root_device_id UUID;
