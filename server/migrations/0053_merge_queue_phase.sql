-- Where a running merge has got to: 'pipeline' while it builds and tests the
-- candidate, 'landing' from the push to main on. NULL when it is not running.
-- A host restart only puts a merge back in line if it stopped in the pipeline,
-- where it has not changed main yet.
ALTER TABLE merge_queue ADD COLUMN phase TEXT CHECK (phase IN ('pipeline', 'landing'));
