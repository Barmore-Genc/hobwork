-- Merges run one at a time on the host: a pipeline VM is the biggest VM a merge
-- starts, and a second merge would take the room the first one needs.
CREATE TABLE merge_queue (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  branch TEXT NOT NULL,
  summary TEXT NOT NULL,
  agent_id INTEGER REFERENCES agents (id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'merged', 'conflict', 'failed')),
  -- What the merge waits for, or why it ended.
  message TEXT NOT NULL DEFAULT '',
  -- How often the host had no room, so a merge cannot wait forever.
  attempts INTEGER NOT NULL DEFAULT 0,
  pipeline_run_id INTEGER REFERENCES pipeline_runs (id) ON DELETE SET NULL,
  version_number INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  started_at TEXT,
  finished_at TEXT
) STRICT;

-- The same branch cannot be merged twice at once: a second request while one is
-- queued or running is refused instead of waiting behind itself.
CREATE UNIQUE INDEX merge_queue_active ON merge_queue (project_id, branch) WHERE status IN ('queued', 'running');
CREATE INDEX merge_queue_pending ON merge_queue (status, id);
