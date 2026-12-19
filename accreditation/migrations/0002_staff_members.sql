-- WhatsApp access list. Only ACTIVE rows here may send evidence (staff) or approve
-- (naac_coordinator). Roles change only from the admin "Staff members" screen.
CREATE TABLE IF NOT EXISTS staff_members (
  id            TEXT PRIMARY KEY,
  institute_id  TEXT NOT NULL,
  name          TEXT NOT NULL,
  phone         TEXT NOT NULL,          -- always +91XXXXXXXXXX
  role          TEXT NOT NULL CHECK (role IN ('staff', 'naac_coordinator')),
  active        INTEGER NOT NULL DEFAULT 1,
  added_by      TEXT NOT NULL,
  added_at      TEXT NOT NULL,
  UNIQUE (institute_id, phone)
);
CREATE INDEX IF NOT EXISTS idx_staff_phone ON staff_members (phone, active);
