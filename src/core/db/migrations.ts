/** Append only: never edit a migration that has shipped. Index + 1 = schema version. */
export const MIGRATIONS: string[] = [
  `
  CREATE TABLE agent_templates (
    id TEXT PRIMARY KEY, current_version INTEGER NOT NULL, archived INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE template_versions (
    template_id TEXT NOT NULL REFERENCES agent_templates(id),
    version INTEGER NOT NULL, config TEXT NOT NULL, created_at INTEGER NOT NULL,
    PRIMARY KEY (template_id, version)
  );
  CREATE TABLE projects (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE,
    repo_path TEXT NOT NULL, default_branch TEXT NOT NULL,
    doc TEXT NOT NULL DEFAULT '', budget TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL
  );
  CREATE TABLE project_doc_revisions (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    author TEXT NOT NULL, reason TEXT NOT NULL, content TEXT NOT NULL, created_at INTEGER NOT NULL
  );
  CREATE TABLE agent_instances (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
    template_id TEXT NOT NULL REFERENCES agent_templates(id), name TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'idle'
      CHECK (status IN ('idle','running','waiting-for-approval','paused')),
    worktree_path TEXT NOT NULL, git_dir TEXT NOT NULL, branch TEXT NOT NULL,
    overrides TEXT NOT NULL, board_checked_at INTEGER NOT NULL DEFAULT 0,
    deleted_at INTEGER, created_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX instance_name ON agent_instances(project_id, name) WHERE deleted_at IS NULL;
  CREATE TABLE runs (
    id TEXT PRIMARY KEY, instance_id TEXT NOT NULL REFERENCES agent_instances(id),
    template_id TEXT NOT NULL, template_version INTEGER NOT NULL,
    input TEXT NOT NULL, output TEXT, error TEXT,
    status TEXT NOT NULL CHECK (status IN ('running','succeeded','failed','cancelled')),
    session_id TEXT, expected_duration_ms INTEGER, started_at INTEGER NOT NULL, ended_at INTEGER,
    FOREIGN KEY (template_id, template_version) REFERENCES template_versions(template_id, version)
  );
  CREATE INDEX runs_by_instance ON runs(instance_id, started_at);
  CREATE TABLE run_events (
    id INTEGER PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    at INTEGER NOT NULL, event TEXT NOT NULL
  );
  CREATE INDEX events_by_run ON run_events(run_id, id);
  CREATE TABLE calls (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
    caller_id TEXT NOT NULL REFERENCES agent_instances(id),
    callee_id TEXT NOT NULL REFERENCES agent_instances(id),
    parent_call_id TEXT REFERENCES calls(id), run_id TEXT REFERENCES runs(id),
    kind TEXT NOT NULL CHECK (kind IN ('ask','task')),
    message TEXT NOT NULL, reason TEXT NOT NULL, reply TEXT, error TEXT,
    depth INTEGER NOT NULL, tokens INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL,
    approval_id TEXT REFERENCES approval_requests(id), created_at INTEGER NOT NULL, ended_at INTEGER
  );
  CREATE TABLE memory_entries (
    id TEXT PRIMARY KEY, instance_id TEXT NOT NULL REFERENCES agent_instances(id),
    type TEXT NOT NULL CHECK (type IN ('summary','fact','compacted')),
    text TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE TABLE board_posts (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
    instance_id TEXT REFERENCES agent_instances(id), -- NULL = posted by the user
    text TEXT NOT NULL, tags TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL
  );
  CREATE TABLE approval_requests (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('permission','interrupt','communication','budget','merge')),
    project_id TEXT NOT NULL REFERENCES projects(id),
    instance_id TEXT NOT NULL REFERENCES agent_instances(id), run_id TEXT REFERENCES runs(id),
    summary TEXT NOT NULL, reason TEXT NOT NULL, payload TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending','approved','denied','queued','cancelled')),
    decision TEXT, created_at INTEGER NOT NULL, resolved_at INTEGER
  );
  CREATE INDEX approvals_by_status ON approval_requests(status);
  CREATE TABLE usage_records (
    id TEXT PRIMARY KEY, run_id TEXT REFERENCES runs(id), call_id TEXT REFERENCES calls(id),
    model TEXT NOT NULL, input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL,
    cached_tokens INTEGER NOT NULL, cost_usd REAL NOT NULL, created_at INTEGER NOT NULL
  );
  CREATE TABLE audit_log (
    id INTEGER PRIMARY KEY, at INTEGER NOT NULL, instance_id TEXT NOT NULL, run_id TEXT,
    action TEXT NOT NULL, outcome TEXT NOT NULL, detail TEXT NOT NULL
  );
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `,
  `
  ALTER TABLE calls ADD COLUMN caller_run_id TEXT;
  CREATE INDEX calls_by_run ON calls(run_id);
  CREATE INDEX calls_by_project ON calls(project_id, created_at);
  CREATE INDEX memory_by_instance ON memory_entries(instance_id, created_at);
  CREATE INDEX posts_by_project ON board_posts(project_id, created_at);
  CREATE INDEX usage_by_run ON usage_records(run_id);
  `,
  // Whether the caller has been told how a call ended. NULL = nothing to tell. See CallReport.
  `ALTER TABLE calls ADD COLUMN report TEXT;`,
  // Activity graph and checkpoints (milestone 7). Rewound history is flagged, never deleted.
  `
  CREATE TABLE graph_groups (
    id TEXT PRIMARY KEY, instance_id TEXT NOT NULL REFERENCES agent_instances(id), run_id TEXT NOT NULL REFERENCES runs(id),
    request TEXT NOT NULL, summary TEXT, discarded INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, closed_at INTEGER
  );
  CREATE INDEX groups_by_instance ON graph_groups(instance_id);
  CREATE INDEX groups_by_run ON graph_groups(run_id);
  CREATE TABLE graph_events (
    id TEXT PRIMARY KEY, group_id TEXT NOT NULL REFERENCES graph_groups(id), instance_id TEXT NOT NULL,
    kind TEXT NOT NULL, label TEXT NOT NULL, target TEXT, target_instance_id TEXT, call_id TEXT, at INTEGER NOT NULL
  );
  CREATE INDEX events_by_group ON graph_events(group_id);
  CREATE TABLE checkpoints (
    id TEXT PRIMARY KEY, agent_instance_id TEXT NOT NULL REFERENCES agent_instances(id),
    group_id TEXT NOT NULL REFERENCES graph_groups(id), n INTEGER NOT NULL,
    ref TEXT NOT NULL, commit_sha TEXT NOT NULL, branch_head TEXT NOT NULL,
    session_ref TEXT, event_seq INTEGER NOT NULL, discarded INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
  );
  CREATE INDEX checkpoints_by_agent ON checkpoints(agent_instance_id, n);
  -- 1 = the next run starts a fresh session (after a rewind), whatever it was asked to resume.
  ALTER TABLE agent_instances ADD COLUMN fresh_session INTEGER NOT NULL DEFAULT 0;
  -- Things to tell an agent at the start of its next run.
  CREATE TABLE agent_notices (
    id INTEGER PRIMARY KEY, instance_id TEXT NOT NULL REFERENCES agent_instances(id), text TEXT NOT NULL, created_at INTEGER NOT NULL
  );
  `,
  // Checkpoints: groups are ordered by when they closed (what a checkpoint number follows), and old snapshots can be pruned.
  `
  ALTER TABLE graph_groups ADD COLUMN closed_seq INTEGER;
  UPDATE graph_groups SET closed_seq = rowid WHERE closed_at IS NOT NULL;
  ALTER TABLE checkpoints ADD COLUMN pruned INTEGER NOT NULL DEFAULT 0;
  `,
  // YOLO mode: actions the app allowed without asking are marked, in the audit log and on the graph.
  `
  ALTER TABLE audit_log ADD COLUMN auto_allowed INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE graph_events ADD COLUMN auto_allowed INTEGER NOT NULL DEFAULT 0;
  `,
  // Standalone agents: general agents with no project. Each has a hidden bookkeeping row in projects (standalone = 1; never
  // listed, no repo) so approvals, YOLO and usage keep their one shape. folder_kind: NULL = a project agent.
  `
  ALTER TABLE projects ADD COLUMN standalone INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE agent_instances ADD COLUMN folder_kind TEXT CHECK (folder_kind IN ('private','existing'));
  `,
  // Blank standalone agents: each has its own hidden, empty template (hidden = 1). Never listed in the library, never editable
  // or deletable from it; existing templates are all hidden = 0.
  `
  ALTER TABLE agent_templates ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0;
  `,
  // Extra read access: the read-only folders and files one agent (project or standalone) may read outside its sandbox.
  // Per agent, never per template. No rows = nothing granted, which is every existing agent.
  `
  CREATE TABLE agent_read_paths (
    id INTEGER PRIMARY KEY, instance_id TEXT NOT NULL REFERENCES agent_instances(id), path TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('folder','file')), added_at INTEGER NOT NULL,
    UNIQUE (instance_id, path)
  );
  `,
  // Access an agent asked for and the user approved (request_access): not asked about again. writable = it may also write there.
  `
  ALTER TABLE agent_read_paths ADD COLUMN approved INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE agent_read_paths ADD COLUMN writable INTEGER NOT NULL DEFAULT 0;
  `,
  // Display order of a project's agents. Backfilled per project by creation, so nothing moves. Deleted rows keep a harmless number.
  `
  ALTER TABLE agent_instances ADD COLUMN position INTEGER;
  UPDATE agent_instances SET position = (
    SELECT COUNT(*) FROM agent_instances o WHERE o.project_id = agent_instances.project_id
      AND (o.created_at < agent_instances.created_at OR (o.created_at = agent_instances.created_at AND o.id < agent_instances.id))
  );
  `,
  // Team members become independent copies of a template's current config (own id, own permissions), not links. Members whose
  // template is gone (deleted or hidden) are dropped; members that already have no templateId are left as they are.
  `
  UPDATE settings SET value = (
    SELECT COALESCE(json_group_array(json(team.j)), '[]') FROM (
      SELECT json_object('id', json_extract(t.value, '$.id'), 'name', json_extract(t.value, '$.name'), 'members', json((
        SELECT COALESCE(json_group_array(json(x.j)), '[]') FROM (
          SELECT CASE WHEN json_extract(m.value, '$.templateId') IS NULL THEN json(m.value)
            ELSE json_patch(v.config, json_object('id',
              lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-a' ||
              substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6))),
              'name', json_extract(m.value, '$.name'))) END AS j
          FROM json_each(t.value, '$.members') m
          LEFT JOIN agent_templates a ON a.id = json_extract(m.value, '$.templateId') AND a.archived = 0 AND a.hidden = 0
          LEFT JOIN template_versions v ON v.template_id = a.id AND v.version = a.current_version
          WHERE json_extract(m.value, '$.templateId') IS NULL OR v.template_id IS NOT NULL
          ORDER BY m.key
        ) x
      ))) AS j
      FROM json_each(settings.value) t ORDER BY t.key
    ) team
  ) WHERE key = 'teams';
  `,
  // A project's to-do list: written by the user in the window, read-only for agents.
  `
  CREATE TABLE todos (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    title TEXT NOT NULL, details TEXT NOT NULL DEFAULT '', position INTEGER NOT NULL, done INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, completed_at INTEGER
  );
  CREATE INDEX todos_project ON todos(project_id);
  `,
  // A project's Files: who added and last changed each. The content is on disk, in <data dir>/projects/<id>/files/.
  `
  CREATE TABLE project_files (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL, size INTEGER NOT NULL,
    added_by_kind TEXT NOT NULL, added_by_agent_id TEXT, added_by_name TEXT NOT NULL,
    last_changed_kind TEXT NOT NULL, last_changed_by TEXT NOT NULL,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    PRIMARY KEY (project_id, name)
  );
  `,
  // To-dos get an In progress column: status is open, in_progress or done. Existing open/done rows keep their meaning; done mirrors status.
  `
  ALTER TABLE todos ADD COLUMN status TEXT NOT NULL DEFAULT 'open';
  UPDATE todos SET status = CASE WHEN done = 1 THEN 'done' ELSE 'open' END;
  `,
  // Which agent last changed a to-do (NULL = the user).
  `
  ALTER TABLE todos ADD COLUMN last_changed_agent TEXT;
  `,
  // Where an agent came from, for its Identity tab: origin_kind 'library' | 'team' | 'blank', NULL = unknown (made before this was
  // recorded). For 'library' the source template's id, and its version and name when the agent was made. Agents already in a project
  // that use a library template directly are 'library' with no recorded version or name; every other old agent stays unknown.
  `
  ALTER TABLE agent_instances ADD COLUMN origin_kind TEXT;
  ALTER TABLE agent_instances ADD COLUMN source_template_id TEXT;
  ALTER TABLE agent_instances ADD COLUMN source_template_version INTEGER;
  ALTER TABLE agent_instances ADD COLUMN source_template_name TEXT;
  UPDATE agent_instances SET origin_kind = 'library', source_template_id = template_id
    WHERE template_id IN (SELECT id FROM agent_templates WHERE hidden = 0);
  -- Standalone agents on a hidden template are the blank ones (only they, and team members, have one; team members are project agents).
  UPDATE agent_instances SET origin_kind = 'blank'
    WHERE folder_kind IS NOT NULL AND template_id IN (SELECT id FROM agent_templates WHERE hidden = 1);
  `,
  // One place for permissions: the per-agent exceptions ("overrides") are folded into the agent's own saved settings, so the agent's
  // effective permissions stay exactly what they were (exception modes win over the template's; exception commands follow the template's).
  // An agent that still uses a library template directly gets a hidden copy of its own first; the library template is not touched.
  // An agent already on its own hidden copy gets a new version of it (past runs keep the version they used). Overrides are then emptied.
  `
  CREATE TEMP TABLE fold_overrides AS
  SELECT i.id instance_id, i.template_id old_tid, t.current_version ver, lower(hex(randomblob(16))) new_tid,
    (t.hidden = 1 AND (SELECT count(*) FROM agent_instances x WHERE x.template_id = i.template_id) = 1) own,
    json_set(v.config,
      '$.permissions.modes', json_patch(COALESCE(json_extract(v.config, '$.permissions.modes'), '{}'), COALESCE(json_extract(i.overrides, '$.modes'), '{}')),
      '$.permissions.commands', json((SELECT json_group_array(c.value) FROM (
        SELECT 0 s, key k, value FROM json_each(v.config, '$.permissions.commands')
        UNION ALL SELECT 1 s, key k, value FROM json_each(i.overrides, '$.commands') ORDER BY s, k) c))) cfg
  FROM agent_instances i
  JOIN agent_templates t ON t.id = i.template_id
  JOIN template_versions v ON v.template_id = t.id AND v.version = t.current_version
  WHERE json_array_length(i.overrides, '$.commands') > 0 OR (SELECT count(*) FROM json_each(i.overrides, '$.modes')) > 0;
  INSERT INTO agent_templates (id, current_version, hidden) SELECT new_tid, 1, 1 FROM fold_overrides WHERE own = 0;
  INSERT INTO template_versions SELECT new_tid, 1, cfg, CAST(strftime('%s', 'now') AS INTEGER) * 1000 FROM fold_overrides WHERE own = 0;
  UPDATE agent_instances SET template_id = (SELECT f.new_tid FROM fold_overrides f WHERE f.instance_id = agent_instances.id)
    WHERE id IN (SELECT instance_id FROM fold_overrides WHERE own = 0);
  INSERT INTO template_versions SELECT old_tid, ver + 1, cfg, CAST(strftime('%s', 'now') AS INTEGER) * 1000 FROM fold_overrides WHERE own = 1;
  UPDATE agent_templates SET current_version = current_version + 1 WHERE id IN (SELECT old_tid FROM fold_overrides WHERE own = 1);
  UPDATE agent_instances SET overrides = '{"modes":{},"commands":[]}' WHERE id IN (SELECT instance_id FROM fold_overrides);
  DROP TABLE fold_overrides;
  `,
  // To-do columns. A to-do's status is the id of its column: open, in_progress, done, or a custom column's id. Every existing project
  // gets the three built-in columns in the old order; existing to-dos are unchanged. (Projects made later get theirs on first use.)
  `
  CREATE TABLE todo_columns (
    project_id TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, position INTEGER NOT NULL, builtin INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (project_id, id)
  );
  INSERT INTO todo_columns (project_id, id, name, position, builtin) SELECT id, 'open', 'Open', 0, 1 FROM projects;
  INSERT INTO todo_columns (project_id, id, name, position, builtin) SELECT id, 'in_progress', 'In progress', 1, 1 FROM projects;
  INSERT INTO todo_columns (project_id, id, name, position, builtin) SELECT id, 'done', 'Completed', 2, 1 FROM projects;
  `,
  // Per-project branch settings, set only from the window: extra protected branches and the allow-list of merge targets (JSON arrays of names).
  `
  ALTER TABLE projects ADD COLUMN protected_branches TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE projects ADD COLUMN merge_targets TEXT NOT NULL DEFAULT '[]';
  `,
  // Organization of teams: a project holds a tree of teams (org_teams; "teams" is the saved-list setting). Each has one git folder.
  // agent_instances.team_id: the team an agent belongs to (NULL = floating). repo_path: a floating agent's own repository (stored only for now).
  // Every real project gets one root team mirroring its folder and default branch; its agents join it. Standalone rows are untouched.
  `
  CREATE TABLE IF NOT EXISTS org_teams (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_team_id TEXT, name TEXT NOT NULL,
    repo_path TEXT NOT NULL, default_branch TEXT NOT NULL, doc TEXT NOT NULL DEFAULT '', budget TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS org_teams_project ON org_teams (project_id);
  CREATE INDEX IF NOT EXISTS org_teams_parent ON org_teams (parent_team_id);
  ALTER TABLE agent_instances ADD COLUMN team_id TEXT;
  ALTER TABLE agent_instances ADD COLUMN repo_path TEXT;
  INSERT INTO org_teams (id, project_id, parent_team_id, name, repo_path, default_branch, doc, budget, created_at)
    SELECT lower(hex(randomblob(16))), p.id, NULL, p.name, p.repo_path, p.default_branch, '', '{}', p.created_at
    FROM projects p WHERE p.standalone = 0 AND NOT EXISTS (SELECT 1 FROM org_teams t WHERE t.project_id = p.id);
  UPDATE agent_instances SET team_id = (SELECT t.id FROM org_teams t WHERE t.project_id = agent_instances.project_id AND t.parent_team_id IS NULL ORDER BY t.created_at, t.id LIMIT 1)
    WHERE folder_kind IS NULL AND team_id IS NULL;
  `,
  // Phase 2, per-team folders. Branch settings now belong to a team: each project's values move to its root team (the oldest top-level
  // team), which is the team that mirrors the project's folder. projects.protected_branches / merge_targets stay as the old copy and are
  // no longer read once a team exists. A floating agent also needs its own default branch (its repository is its own).
  `
  ALTER TABLE org_teams ADD COLUMN protected_branches TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE org_teams ADD COLUMN merge_targets TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE agent_instances ADD COLUMN repo_default_branch TEXT;
  UPDATE org_teams SET
    protected_branches = (SELECT p.protected_branches FROM projects p WHERE p.id = org_teams.project_id),
    merge_targets = (SELECT p.merge_targets FROM projects p WHERE p.id = org_teams.project_id)
    WHERE parent_team_id IS NULL AND id = (SELECT t.id FROM org_teams t WHERE t.project_id = org_teams.project_id AND t.parent_team_id IS NULL ORDER BY t.created_at, t.id LIMIT 1);
  `,
  // The root team is now marked, so deleting or moving the oldest top-level team cannot change which team carries the project's branch
  // settings and the unprefixed branch names. Existing projects: the oldest top-level team becomes the root.
  `
  ALTER TABLE org_teams ADD COLUMN is_root INTEGER NOT NULL DEFAULT 0;
  UPDATE org_teams SET is_root = 1
    WHERE parent_team_id IS NULL AND id = (SELECT t.id FROM org_teams t WHERE t.project_id = org_teams.project_id AND t.parent_team_id IS NULL ORDER BY t.created_at, t.id LIMIT 1);
  `,
  // Where each spend belongs, fixed when it is recorded: team_id is the agent's team then, team_path the chain ",team,parent,...,root,"
  // as it was then (NULL = floating). Team budgets sum from team_path, so deleting a sub-team or moving an agent never changes past spend.
  // Older rows are backfilled from the agent's current team.
  `
  ALTER TABLE usage_records ADD COLUMN team_id TEXT;
  ALTER TABLE usage_records ADD COLUMN team_path TEXT;
  WITH RECURSIVE up(start, next, path) AS (
    SELECT id, parent_team_id, ',' || id || ',' FROM org_teams
    UNION ALL
    SELECT up.start, t.parent_team_id, up.path || t.id || ',' FROM up JOIN org_teams t ON t.id = up.next WHERE length(up.path) < 20000
  )
  UPDATE usage_records SET
    team_id = (SELECT i.team_id FROM runs r JOIN agent_instances i ON i.id = r.instance_id WHERE r.id = usage_records.run_id),
    team_path = (SELECT up.path FROM up WHERE up.next IS NULL AND up.start = (SELECT i.team_id FROM runs r JOIN agent_instances i ON i.id = r.instance_id WHERE r.id = usage_records.run_id));
  CREATE INDEX IF NOT EXISTS usage_by_team ON usage_records (team_id);
  `,
  // Agents in use are independent copies of their library template. Every agent that still points at a library template (or shares a
  // hidden copy with another agent) gets a hidden copy of that template's current settings (identity and permissions) of its own, so
  // nothing about it changes, and later library edits never reach it. Overrides stay as they are, so effective permissions are identical.
  // The record of which library agent an agent came from is dropped (only 'blank', which labels standalone agents, stays).
  `
  CREATE TEMP TABLE own_copy AS
  SELECT instance_id, old_tid, lower(hex(randomblob(16))) new_tid FROM (
    SELECT i.id instance_id, i.template_id old_tid, t.hidden hidden,
      row_number() OVER (PARTITION BY i.template_id ORDER BY i.created_at, i.id) rn
    FROM agent_instances i JOIN agent_templates t ON t.id = i.template_id)
  WHERE hidden = 0 OR rn > 1;
  INSERT INTO agent_templates (id, current_version, hidden) SELECT new_tid, 1, 1 FROM own_copy;
  INSERT INTO template_versions SELECT c.new_tid, 1, v.config, CAST(strftime('%s', 'now') AS INTEGER) * 1000
    FROM own_copy c JOIN agent_templates t ON t.id = c.old_tid JOIN template_versions v ON v.template_id = t.id AND v.version = t.current_version;
  UPDATE agent_instances SET template_id = (SELECT c.new_tid FROM own_copy c WHERE c.instance_id = agent_instances.id)
    WHERE id IN (SELECT instance_id FROM own_copy);
  DROP TABLE own_copy;
  UPDATE agent_instances SET source_template_id = NULL, source_template_version = NULL, source_template_name = NULL;
  UPDATE agent_instances SET origin_kind = NULL WHERE origin_kind IS NOT NULL AND origin_kind <> 'blank';
  `,
  // An optional free-text subcategory on each task (set in the window only). Existing tasks get an empty one.
  `
  ALTER TABLE todos ADD COLUMN subcategory TEXT NOT NULL DEFAULT '';
  `,
  // Agent clones: a project agent can be a group. clone_of = the head's agent id (NULL = the head, or a single agent); clone_index =
  // 1 for the head, 2..N for clones. The head holds the shared definition. Existing agents are all heads of their own.
  `
  ALTER TABLE agent_instances ADD COLUMN clone_of TEXT;
  ALTER TABLE agent_instances ADD COLUMN clone_index INTEGER NOT NULL DEFAULT 1;
  `,
  // Agent names are unique within one team, not the whole project (agents without a team form one group per project).
  `
  DROP INDEX IF EXISTS instance_name;
  CREATE UNIQUE INDEX instance_name ON agent_instances(project_id, COALESCE(team_id, ''), name) WHERE deleted_at IS NULL;
  `,
  // Which agent (by id) last changed a task or project file, so "Last changed by" follows renames and tells same-named agents apart.
  // Older rows have none and keep the stored name.
  `
  ALTER TABLE todos ADD COLUMN last_changed_agent_id TEXT;
  ALTER TABLE project_files ADD COLUMN last_changed_agent_id TEXT;
  `,
  // Which projects the user has connected each standalone agent to (text-only calls in both directions). Off until the user adds one.
  `
  CREATE TABLE standalone_links (agent_id TEXT NOT NULL, project_id TEXT NOT NULL, PRIMARY KEY (agent_id, project_id));
  `,
  // Spend outside any run (an approval agent's judgement): the agent it belongs to. NULL = the run says whose it is.
  `ALTER TABLE usage_records ADD COLUMN instance_id TEXT;`,
];
