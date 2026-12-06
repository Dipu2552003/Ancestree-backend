-- Time-loop split records. A family tree cannot store a person as their own
-- ancestor (R-D1, no PARENT_OF cycles), so a looping lineage (e.g. a fictional
-- tree with time travel) is stored with one person split into two records.
-- same_as_id on the extra record points at the canonical one. The 2D tree
-- ignores it and stays a clean tree; the 3D view fuses each pair back into one
-- node, which closes the real loop there.
ALTER TABLE persons
  ADD COLUMN IF NOT EXISTS same_as_id UUID
  REFERENCES persons(id) ON DELETE SET NULL;
