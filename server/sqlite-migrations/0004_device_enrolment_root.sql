-- Which browser a device descends from (docs/encryption.md §9.4), as
-- PostgreSQL's migrations/0003_device_enrolment_root.sql has it.
--
-- A device created by approving a login-with-device request stores its
-- approver's root; a device connected with the password keeps NULL and is
-- its own root. No foreign key: revoking or deleting the enrolling device
-- must not turn its descendants into roots. Existing rows keep NULL.
ALTER TABLE devices ADD COLUMN enrolled_root_device_id BLOB;
