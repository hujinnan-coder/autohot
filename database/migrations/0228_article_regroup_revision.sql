-- Manual jobs and repair sweeps must agree on the current revision's budget class.
ALTER TABLE articles ADD COLUMN regroup_revision integer;
