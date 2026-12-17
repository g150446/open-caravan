CREATE TABLE IF NOT EXISTS ai_phone_targets (
  patient_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  phone TEXT NOT NULL,
  PRIMARY KEY (patient_id, phone)
);

-- Keep only targets that still refer to a contact on an active patient.
-- Patient contacts are stored with ASCII digits, parentheses, blanks, and hyphens.
CREATE TRIGGER IF NOT EXISTS ai_phone_targets_patient_update
AFTER UPDATE OF data ON records
WHEN OLD.kind = 'patients'
BEGIN
  DELETE FROM ai_phone_targets
  WHERE patient_id = OLD.id AND (
    coalesce(json_extract(NEW.data, '$.active'), 0) <> 1
    OR coalesce(json_extract(NEW.data, '$.deleted'), 0) <> 0
    OR phone NOT IN (
      SELECT CASE WHEN substr(number, 1, 3) = '+81' THEN '0' || substr(number, 4) ELSE number END
      FROM (
        SELECT replace(replace(replace(replace(json_extract(value, '$.phone'), '-', ''), ' ', ''), '(', ''), ')', '') AS number
        FROM json_each(NEW.data, '$.phoneContacts')
        WHERE json_type(value, '$.phone') = 'text'
      )
    )
  );
END;
