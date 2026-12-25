-- A small store at schema version 7, as the Nest before presets wrote it (its own store, dumped).
CREATE TABLE events (
  gseq INTEGER PRIMARY KEY AUTOINCREMENT,
  stream_kind TEXT NOT NULL,
  stream_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  at TEXT NOT NULL,
  project TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  run_id TEXT,
  payload TEXT NOT NULL,
  UNIQUE (stream_kind, stream_id, seq)
);
CREATE INDEX events_project ON events (project, gseq);
CREATE INDEX events_thread ON events (thread_id, gseq);
CREATE INDEX events_run ON events (run_id, gseq) WHERE run_id IS NOT NULL;
CREATE TABLE threads (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  agent TEXT NOT NULL,
  key TEXT,
  archived INTEGER NOT NULL,
  deleted_at TEXT,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  doc TEXT NOT NULL
);
CREATE UNIQUE INDEX threads_key ON threads (project, agent, key)
  WHERE key IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX threads_updated ON threads (updated_at);
CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads (id) DEFERRABLE INITIALLY DEFERRED,
  project TEXT NOT NULL,
  agent TEXT NOT NULL,
  state TEXT NOT NULL,
  parent_run TEXT,
  root_run TEXT NOT NULL,
  depth INTEGER NOT NULL,
  idempotency_key TEXT,
  supersede_key TEXT,
  gseq INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  ended_at TEXT,
  doc TEXT NOT NULL
);
CREATE INDEX runs_thread ON runs (thread_id, gseq);
CREATE INDEX runs_parent ON runs (parent_run) WHERE parent_run IS NOT NULL;
CREATE INDEX runs_root ON runs (root_run);
CREATE INDEX runs_state ON runs (state);
CREATE TABLE requests (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs (id) DEFERRABLE INITIALLY DEFERRED,
  thread_id TEXT NOT NULL,
  project TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  doc TEXT NOT NULL
);
CREATE INDEX requests_run ON requests (run_id, status);
CREATE INDEX requests_thread ON requests (thread_id, status);
CREATE TABLE run_leases (
  run_id TEXT PRIMARY KEY REFERENCES runs (id) DEFERRABLE INITIALLY DEFERRED,
  owner TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX run_leases_owner ON run_leases (owner);
CREATE TABLE run_waits (
  run_id TEXT PRIMARY KEY REFERENCES runs (id) DEFERRABLE INITIALLY DEFERRED,
  wait_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  fail_fast INTEGER NOT NULL,
  timeout_at INTEGER,
  doc TEXT NOT NULL
);
CREATE TABLE run_wait_targets (
  target_run TEXT NOT NULL,
  waiter_run TEXT NOT NULL REFERENCES run_waits (run_id) ON DELETE CASCADE,
  PRIMARY KEY (target_run, waiter_run)
);
CREATE INDEX run_wait_targets_waiter ON run_wait_targets (waiter_run);
CREATE TABLE outbox (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  dedupe_key TEXT UNIQUE,
  run_at INTEGER NOT NULL,
  lease_owner TEXT,
  lease_expires_at INTEGER,
  attempts INTEGER NOT NULL,
  last_error TEXT,
  doc TEXT NOT NULL
);
CREATE INDEX outbox_due ON outbox (run_at);
CREATE TABLE schedules (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  agent TEXT NOT NULL,
  thread_id TEXT,
  enabled INTEGER NOT NULL,
  next_run_at INTEGER,
  owner_run TEXT,
  created_at TEXT NOT NULL,
  doc TEXT NOT NULL
);
CREATE INDEX schedules_due ON schedules (enabled, next_run_at);
CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  project TEXT NOT NULL,
  doc TEXT NOT NULL
);
CREATE INDEX workspaces_thread ON workspaces (thread_id);
CREATE TABLE model_cooldowns (
  model TEXT PRIMARY KEY,
  until INTEGER NOT NULL,
  reason TEXT
  , window TEXT);
CREATE TABLE workers (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  owner TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  since TEXT NOT NULL
);
CREATE TABLE steers (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs (id) DEFERRABLE INITIALLY DEFERRED,
  thread_id TEXT NOT NULL,
  project TEXT NOT NULL,
  status TEXT NOT NULL,
  idempotency_key TEXT,
  gseq INTEGER NOT NULL,
  doc TEXT NOT NULL
);
CREATE UNIQUE INDEX steers_key ON steers (run_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE INDEX steers_run ON steers (run_id, gseq);
CREATE INDEX steers_thread ON steers (thread_id, gseq);
CREATE INDEX steers_status ON steers (status, gseq);
CREATE TABLE schedule_executions (
  id TEXT PRIMARY KEY,
  schedule_id TEXT NOT NULL,
  state TEXT NOT NULL,
  doc TEXT NOT NULL
);
CREATE INDEX schedule_executions_schedule ON schedule_executions (schedule_id, state);
CREATE INDEX schedule_executions_state ON schedule_executions (state);
CREATE INDEX runs_gseq ON runs (gseq);
CREATE INDEX runs_created ON runs (created_at, gseq);
CREATE INDEX runs_key ON runs (idempotency_key, gseq) WHERE idempotency_key IS NOT NULL;
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  doc TEXT NOT NULL
);
CREATE TABLE follows (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  state TEXT NOT NULL,
  ended_at TEXT,
  doc TEXT NOT NULL
);
CREATE INDEX follows_state ON follows (state);
CREATE INDEX follows_ended ON follows (ended_at) WHERE ended_at IS NOT NULL;
CREATE TABLE signals (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL,
  project TEXT NOT NULL,
  name TEXT NOT NULL,
  payload TEXT,
  at TEXT NOT NULL,
  UNIQUE (project, id)
);
CREATE INDEX signals_name ON signals (project, name, seq);
CREATE INDEX signals_at ON signals (at);

INSERT INTO events (gseq, stream_kind, stream_id, seq, type, at, project, thread_id, run_id, payload) VALUES
  (1, 'thread', 'thr_lint', 0, 'thread.created', '2026-10-01T09:01:00.000Z', 'p', 'thr_lint', NULL, '{"type":"thread.created","thread":"thr_lint","project":"p","agent":"lint","key":"issue-1","title":"By lint","origin":{"kind":"caller","actor":{"kind":"user","id":"ada"}}}'),
  (2, 'thread', 'thr_old', 0, 'thread.created', '2026-10-01T09:02:00.000Z', 'p', 'thr_old', NULL, '{"type":"thread.created","thread":"thr_old","project":"p","agent":"old","key":"issue-1","title":"By old","origin":{"kind":"caller","actor":{"kind":"user","id":"ada"}}}'),
  (3, 'thread', 'thr_review', 0, 'thread.created', '2026-10-01T09:03:00.000Z', 'p', 'thr_review', NULL, '{"type":"thread.created","thread":"thr_review","project":"p","agent":"review","key":"issue-1","title":"By review","data":{"agent":"kept","repo":"acme"},"origin":{"kind":"caller","actor":{"kind":"user","id":"ada"}}}'),
  (4, 'thread', 'thr_old', 1, 'thread.deleted', '2026-10-01T09:04:00.000Z', 'p', 'thr_old', NULL, '{"type":"thread.deleted","by":{"kind":"user","id":"ada"}}'),
  (5, 'thread', 'thr_taken', 0, 'thread.created', '2026-10-01T09:05:00.000Z', 'p', 'thr_taken', NULL, '{"type":"thread.created","thread":"thr_taken","project":"p","agent":"lint","key":"lint:issue-1","title":"By lint","origin":{"kind":"caller","actor":{"kind":"user","id":"ada"}}}'),
  (6, 'run', 'run_review', 0, 'run.started', '2026-10-01T09:06:00.000Z', 'p', 'thr_review', 'run_review', '{"type":"run.started","run":"run_review","thread":"thr_review","project":"p","agent":"review","origin":{"kind":"caller","actor":{"kind":"user","id":"ada"}},"input":{"kind":"message","text":"Go"},"models":["claude/opus",{"model":"codex","effort":"high"},"gone/x"],"permissions":"auto","idempotencyKey":"k1","modelOptions":{"fastMode":true}}'),
  (7, 'run', 'run_review', 1, 'attempt.started', '2026-10-01T09:07:00.000Z', 'p', 'thr_review', 'run_review', '{"type":"attempt.started","model":"claude/opus","session":"s1","resumed":false,"preamble":"none"}'),
  (8, 'run', 'run_review', 2, 'turn.started', '2026-10-01T09:07:00.000Z', 'p', 'thr_review', 'run_review', '{"type":"turn.started","turn":"t0","session":"s1","model":"claude-opus-4-8","index":0,"input":{"kind":"message","text":"Go"}}'),
  (9, 'run', 'run_review', 3, 'usage', '2026-10-01T09:07:00.000Z', 'p', 'thr_review', 'run_review', '{"type":"usage","inputTokens":10,"outputTokens":1,"cost":{"amount":0.5,"currency":"USD"}}'),
  (10, 'run', 'run_review', 4, 'attempt.failed', '2026-10-01T09:07:00.000Z', 'p', 'thr_review', 'run_review', '{"type":"attempt.failed","model":"claude/opus","error":{"kind":"usage_limit","reason":"failed","message":"Out."}}'),
  (11, 'run', 'run_review', 5, 'attempt.skipped', '2026-10-01T09:07:00.000Z', 'p', 'thr_review', 'run_review', '{"type":"attempt.skipped","model":"gone/x","kind":"unknown_harness","reason":"Nest does not have it."}'),
  (12, 'run', 'run_review', 6, 'attempt.started', '2026-10-01T09:07:00.000Z', 'p', 'thr_review', 'run_review', '{"type":"attempt.started","model":"codex","session":"s2","resumed":false,"preamble":"history"}'),
  (13, 'run', 'run_review', 7, 'context.handoff', '2026-10-01T09:07:00.000Z', 'p', 'thr_review', 'run_review', '{"type":"context.handoff","model":"codex","session":"s2","scope":"thread","from":["claude/opus","pi"],"runs":["run_review"],"omittedRuns":0,"omittedTurns":0,"shortened":0,"bytes":12}'),
  (14, 'run', 'run_review', 8, 'turn.started', '2026-10-01T09:07:00.000Z', 'p', 'thr_review', 'run_review', '{"type":"turn.started","turn":"t1","session":"s2","model":"gpt-5.6","index":1,"input":{"kind":"message","text":"Go"}}'),
  (15, 'run', 'run_review', 9, 'usage', '2026-10-01T09:07:00.000Z', 'p', 'thr_review', 'run_review', '{"type":"usage","inputTokens":7,"outputTokens":1}'),
  (16, 'run', 'run_review', 10, 'usage', '2026-10-01T09:07:00.000Z', 'p', 'thr_review', 'run_review', '{"type":"usage","inputTokens":5,"outputTokens":1}'),
  (17, 'run', 'run_review', 11, 'run.succeeded', '2026-10-01T09:07:00.000Z', 'p', 'thr_review', 'run_review', '{"type":"run.succeeded","text":"Fine.","output":{"ok":true},"model":"codex","usage":{"inputTokens":22,"outputTokens":3}}'),
  (18, 'run', 'run_exhausted', 0, 'run.started', '2026-10-01T09:08:00.000Z', 'p', 'thr_review', 'run_exhausted', '{"type":"run.started","run":"run_exhausted","thread":"thr_review","project":"p","agent":"review","origin":{"kind":"caller","actor":{"kind":"user","id":"ada"}},"input":{"kind":"message","text":"Go"},"models":["claude/opus"],"permissions":"auto"}'),
  (19, 'run', 'run_exhausted', 1, 'run.failed', '2026-10-01T09:09:00.000Z', 'p', 'thr_review', 'run_exhausted', '{"type":"run.failed","error":{"_tag":"ModelsExhausted","attempts":[{"model":"claude/opus","kind":"usage_limit","reason":"claude hit its usage limit.","until":"2026-10-01T12:00:00.000Z"},{"model":"codex","kind":"cooling","reason":"It is cooling."},{"model":"gone/x","kind":"unknown_harness","reason":"Nest does not have it."}],"message":"No model could answer:\n  claude/opus: usage_limit: claude hit its usage limit.\n  codex: cooling: It is cooling.\n  gone/x: unknown_harness: Nest does not have it."}}'),
  (20, 'run', 'run_unknown', 0, 'run.started', '2026-10-01T09:10:00.000Z', 'p', 'thr_review', 'run_unknown', '{"type":"run.started","run":"run_unknown","thread":"thr_review","project":"p","agent":"review","origin":{"kind":"caller","actor":{"kind":"user","id":"ada"}},"input":{"kind":"message","text":"Go"},"models":["claude/opus"],"permissions":"auto"}'),
  (21, 'run', 'run_unknown', 1, 'run.failed', '2026-10-01T09:11:00.000Z', 'p', 'thr_review', 'run_unknown', '{"type":"run.failed","error":{"_tag":"UnknownAgent","agent":"review","known":["lint"],"message":"There is no agent \"review\". Agents: lint."}}'),
  (22, 'run', 'run_harness', 0, 'run.started', '2026-10-01T09:12:00.000Z', 'p', 'thr_review', 'run_harness', '{"type":"run.started","run":"run_harness","thread":"thr_review","project":"p","agent":"review","origin":{"kind":"caller","actor":{"kind":"user","id":"ada"}},"input":{"kind":"message","text":"Go"},"models":["claude/opus"],"permissions":"auto"}'),
  (23, 'run', 'run_harness', 1, 'run.failed', '2026-10-01T09:13:00.000Z', 'p', 'thr_review', 'run_harness', '{"type":"run.failed","error":{"_tag":"InvalidDispatch","reason":"unknown_harness","agent":"review","model":"gone/x","harness":"gone","issues":"Harnesses: claude.","message":"Model \"gone/x\" names harness \"gone\", which Nest does not have. Harnesses: claude."}}'),
  (24, 'thread', 'thr_plain', 0, 'thread.created', '2026-10-01T09:14:00.000Z', 'p', 'thr_plain', NULL, '{"type":"thread.created","thread":"thr_plain","project":"p","agent":"default","title":"By default","origin":{"kind":"caller","actor":{"kind":"user","id":"ada"}}}'),
  (25, 'run', 'run_plain', 0, 'run.started', '2026-10-01T09:15:00.000Z', 'p', 'thr_plain', 'run_plain', '{"type":"run.started","run":"run_plain","thread":"thr_plain","project":"p","agent":"default","origin":{"kind":"caller","actor":{"kind":"user","id":"ada"}},"input":{"kind":"message","text":"Go"},"models":["pi"],"permissions":"auto","toolkits":{"orchestration":true,"own":{"agents":1}}}'),
  (26, 'run', 'run_plain', 1, 'attempt.started', '2026-10-01T09:16:00.000Z', 'p', 'thr_plain', 'run_plain', '{"type":"attempt.started","model":"pi","session":"s3","resumed":false,"preamble":"none"}'),
  (27, 'run', 'run_plain', 2, 'turn.started', '2026-10-01T09:16:00.000Z', 'p', 'thr_plain', 'run_plain', '{"type":"turn.started","turn":"t0","session":"s3","index":0,"input":{"kind":"message","text":"Go"}}'),
  (28, 'run', 'run_plain', 3, 'usage', '2026-10-01T09:16:00.000Z', 'p', 'thr_plain', 'run_plain', '{"type":"usage","inputTokens":3,"outputTokens":1}'),
  (29, 'run', 'run_plain', 4, 'run.succeeded', '2026-10-01T09:16:00.000Z', 'p', 'thr_plain', 'run_plain', '{"type":"run.succeeded","text":"Hi.","model":"pi"}'),
  (30, 'run', 'run_noresult', 0, 'run.started', '2026-10-01T09:17:00.000Z', 'p', 'thr_plain', 'run_noresult', '{"type":"run.started","run":"run_noresult","thread":"thr_plain","project":"p","agent":"default","origin":{"kind":"caller","actor":{"kind":"user","id":"ada"}},"input":{"kind":"message","text":"Go"},"models":["pi"],"permissions":"auto"}'),
  (31, 'run', 'run_noresult', 1, 'run.failed', '2026-10-01T09:18:00.000Z', 'p', 'thr_plain', 'run_noresult', '{"type":"run.failed","error":{"_tag":"NoResult","agent":"default","reason":"not_submitted","message":"default gave no valid result, even when reminded: it did not call submit_result."}}'),
  (32, 'thread', 'thr_plain', 1, 'compaction.failed', '2026-10-01T09:19:00.000Z', 'p', 'thr_plain', NULL, '{"type":"compaction.failed","request":"cmp_1","error":{"_tag":"UnknownHarness","harness":"gone","known":["pi"],"message":"There is no harness \"gone\". Harnesses: pi."}}'),
  (33, 'thread', 'thr_nightly', 0, 'thread.created', '2026-10-01T09:20:00.000Z', 'p', 'thr_nightly', NULL, '{"type":"thread.created","thread":"thr_nightly","project":"p","agent":"nightly","title":"By nightly","origin":{"kind":"caller","actor":{"kind":"user","id":"ada"}}}'),
  (34, 'run', 'run_nightly', 0, 'run.started', '2026-10-01T09:21:00.000Z', 'p', 'thr_nightly', 'run_nightly', '{"type":"run.started","run":"run_nightly","thread":"thr_nightly","project":"p","agent":"nightly","origin":{"kind":"caller","actor":{"kind":"user","id":"ada"}},"input":{"kind":"message","text":"Go"},"models":[],"permissions":"auto"}'),
  (35, 'run', 'run_nightly', 1, 'job.started', '2026-10-01T09:22:00.000Z', 'p', 'thr_nightly', 'run_nightly', '{"type":"job.started"}'),
  (36, 'run', 'run_nightly', 2, 'step.started', '2026-10-01T09:22:00.000Z', 'p', 'thr_nightly', 'run_nightly', '{"type":"step.started","step":"fetch","kind":"step"}'),
  (37, 'run', 'run_nightly', 3, 'step.completed', '2026-10-01T09:22:00.000Z', 'p', 'thr_nightly', 'run_nightly', '{"type":"step.completed","step":"fetch","value":1}'),
  (38, 'run', 'run_nightly', 4, 'step.started', '2026-10-01T09:22:00.000Z', 'p', 'thr_nightly', 'run_nightly', '{"type":"step.started","step":"look","kind":"agent","run":"run_looks"}'),
  (39, 'thread', 'thr_looks', 0, 'thread.created', '2026-10-01T09:23:00.000Z', 'p', 'thr_looks', NULL, '{"type":"thread.created","thread":"thr_looks","project":"p","agent":"lint","title":"By lint","origin":{"kind":"agent","parentRun":"run_nightly","parentThread":"thr_nightly","rootRun":"run_nightly","depth":1}}'),
  (40, 'run', 'run_looks', 0, 'run.started', '2026-10-01T09:24:00.000Z', 'p', 'thr_looks', 'run_looks', '{"type":"run.started","run":"run_looks","thread":"thr_looks","project":"p","agent":"lint","origin":{"kind":"agent","parentRun":"run_nightly","parentThread":"thr_nightly","rootRun":"run_nightly","depth":1},"input":{"kind":"message","text":"Go"},"models":[{"model":"claude/opus","effort":"low"}],"permissions":"auto","limits":{"maxDepth":2,"maxRuns":8},"ceiling":{"level":"workspace","network":false,"shell":true,"enforce":"strict","permissions":"auto","toolkits":["orchestration","schedules"]}}'),
  (41, 'run', 'run_nightly', 5, 'run.waiting', '2026-10-01T09:25:00.000Z', 'p', 'thr_nightly', 'run_nightly', '{"type":"run.waiting","wait":"w1","mode":"all","targets":["run_looks"]}'),
  (42, 'thread', 'thr_lead', 0, 'thread.created', '2026-10-01T09:27:00.000Z', 'p', 'thr_lead', NULL, '{"type":"thread.created","thread":"thr_lead","project":"p","agent":"lead","title":"By lead","origin":{"kind":"caller","actor":{"kind":"user","id":"ada"}}}'),
  (43, 'run', 'run_lead', 0, 'run.started', '2026-10-01T09:28:00.000Z', 'p', 'thr_lead', 'run_lead', '{"type":"run.started","run":"run_lead","thread":"thr_lead","project":"p","agent":"lead","origin":{"kind":"caller","actor":{"kind":"user","id":"ada"}},"input":{"kind":"message","text":"Go"},"models":["claude/opus"],"permissions":"auto","toolkits":{"orchestration":{"agents":["review","default"],"models":["claude","codex/gpt"],"worktrees":true,"message":"project","maxDepth":3},"schedules":{"scope":"project","agents":["review"],"toolkits":["orchestration"],"maxSchedules":2}}}'),
  (44, 'run', 'run_lead', 1, 'attempt.started', '2026-10-01T09:29:00.000Z', 'p', 'thr_lead', 'run_lead', '{"type":"attempt.started","model":"claude/opus","session":"s4","resumed":false,"preamble":"none"}'),
  (45, 'run', 'run_lead', 2, 'turn.started', '2026-10-01T09:29:00.000Z', 'p', 'thr_lead', 'run_lead', '{"type":"turn.started","turn":"t0","session":"s4","model":"claude-opus-4-8","index":0,"input":{"kind":"message","text":"Go"}}'),
  (46, 'run', 'run_lead', 3, 'run.waiting', '2026-10-01T09:29:00.000Z', 'p', 'thr_lead', 'run_lead', '{"type":"run.waiting","wait":"w2","mode":"all","targets":["run_review","run_nightly","run_plain"]}'),
  (47, 'run', 'run_lead', 4, 'run.resumed', '2026-10-01T09:29:00.000Z', 'p', 'thr_lead', 'run_lead', '{"type":"run.resumed","reason":"children","input":{"kind":"children","wait":"w2","mode":"all","settled":[{"run":"run_review","thread":"thr_review","agent":"review","state":"succeeded","text":"Fine."},{"run":"run_nightly","thread":"thr_nightly","agent":"nightly","state":"failed","error":{"message":"No."}},{"run":"run_plain","thread":"thr_plain","agent":"default","state":"succeeded","text":"Hi."}],"running":[]}}'),
  (48, 'run', 'run_lead', 5, 'attempt.started', '2026-10-01T09:29:00.000Z', 'p', 'thr_lead', 'run_lead', '{"type":"attempt.started","model":"claude/opus","session":"s4","resumed":true,"preamble":"none"}'),
  (49, 'run', 'run_lead', 6, 'turn.started', '2026-10-01T09:29:00.000Z', 'p', 'thr_lead', 'run_lead', '{"type":"turn.started","turn":"t1","session":"s4","model":"claude-opus-4-8","index":1,"input":{"kind":"children","wait":"w2","mode":"all","running":[],"settled":[{"run":"run_review","thread":"thr_review","agent":"review","state":"succeeded","text":"Fine."},{"run":"run_nightly","thread":"thr_nightly","agent":"nightly","state":"failed","error":{"message":"No."}},{"run":"run_plain","thread":"thr_plain","agent":"default","state":"succeeded","text":"Hi."}]}}'),
  (50, 'run', 'run_lead', 7, 'request.opened', '2026-10-01T09:29:00.000Z', 'p', 'thr_lead', 'run_lead', '{"type":"request.opened","request":"req_1","kind":"approval","payload":{"kind":"edit","title":"Edit"}}'),
  (51, 'thread', 'thr_away_a', 0, 'thread.created', '2026-10-01T09:30:00.000Z', 'p', 'thr_away_a', NULL, '{"type":"thread.created","thread":"thr_away_a","project":"p","agent":"review@box","title":"By review@box","data":{"machine":"mch_1","agent":"review"},"origin":{"kind":"caller","actor":{"kind":"user","id":"ada"}}}'),
  (52, 'run', 'run_away_a', 0, 'run.started', '2026-10-01T09:31:00.000Z', 'p', 'thr_away_a', 'run_away_a', '{"type":"run.started","run":"run_away_a","thread":"thr_away_a","project":"p","agent":"review@box","origin":{"kind":"caller","actor":{"kind":"user","id":"ada"}},"input":{"kind":"message","text":"Go"},"models":[],"permissions":"auto","runData":{"title":"There","data":{"repo":"acme"},"model":"claude/opus","effort":"low"},"ceiling":{"level":"workspace","network":false,"shell":true,"enforce":"strict","permissions":"auto","toolkits":["orchestration","schedules"]}}'),
  (53, 'thread', 'thr_away_b', 0, 'thread.created', '2026-10-01T09:32:00.000Z', 'p', 'thr_away_b', NULL, '{"type":"thread.created","thread":"thr_away_b","project":"p","agent":"default@box","title":"By default@box","data":{"machine":"mch_1","agent":"default"},"origin":{"kind":"caller","actor":{"kind":"user","id":"ada"}}}'),
  (54, 'run', 'run_away_b', 0, 'run.started', '2026-10-01T09:33:00.000Z', 'p', 'thr_away_b', 'run_away_b', '{"type":"run.started","run":"run_away_b","thread":"thr_away_b","project":"p","agent":"default@box","origin":{"kind":"caller","actor":{"kind":"user","id":"ada"}},"input":{"kind":"message","text":"Go"},"models":[],"permissions":"auto","runData":{},"ceiling":{"level":"workspace","network":false,"shell":true,"enforce":"strict","permissions":"auto","toolkits":["orchestration","schedules"]}}'),
  (55, 'run', 'run_away_a', 1, 'job.started', '2026-10-01T09:34:00.000Z', 'p', 'thr_away_a', 'run_away_a', '{"type":"job.started"}'),
  (56, 'run', 'run_away_a', 2, 'usage', '2026-10-01T09:34:00.000Z', 'p', 'thr_away_a', 'run_away_a', '{"type":"usage","inputTokens":9,"outputTokens":1,"model":"claude/opus"}'),
  (57, 'run', 'run_away_a', 3, 'usage', '2026-10-01T09:34:00.000Z', 'p', 'thr_away_a', 'run_away_a', '{"type":"usage","inputTokens":2,"outputTokens":1,"model":"codex"}'),
  (58, 'run', 'run_away_a', 4, 'run.succeeded', '2026-10-01T09:34:00.000Z', 'p', 'thr_away_a', 'run_away_a', '{"type":"run.succeeded","text":"Done there.","output":"Done there."}'),
  (59, 'thread', 'thr_copy', 0, 'thread.created', '2026-10-01T09:35:00.000Z', 'p', 'thr_copy', NULL, '{"type":"thread.created","thread":"thr_copy","project":"p","agent":"review","title":"By review","origin":{"kind":"caller","actor":{"kind":"user","id":"ada"}}}'),
  (60, 'thread', 'thr_copy', 1, 'thread.forked', '2026-10-01T09:35:00.000Z', 'p', 'thr_copy', NULL, '{"type":"thread.forked","from":"thr_review","run":"run_review","session":{"model":"codex","id":"s2-copy"},"by":{"kind":"user","id":"ada"}}');

INSERT INTO threads (id, project, agent, key, archived, deleted_at, status, created_at, updated_at, doc) VALUES
  ('thr_lint', 'p', 'lint', 'issue-1', 0, NULL, 'idle', '2026-10-01T09:01:00.000Z', '2026-10-01T09:01:00.000Z', '{"id":"thr_lint","project":"p","agent":"lint","key":"issue-1","title":"By lint","origin":{"kind":"caller","actor":{"kind":"user","id":"ada"}},"archived":false,"status":"idle","runs":0,"createdAt":"2026-10-01T09:01:00.000Z","updatedAt":"2026-10-01T09:01:00.000Z"}'),
  ('thr_old', 'p', 'old', 'issue-1', 0, '2026-10-01T09:04:00.000Z', 'idle', '2026-10-01T09:02:00.000Z', '2026-10-01T09:04:00.000Z', '{"id":"thr_old","project":"p","agent":"old","key":"issue-1","title":"By old","origin":{"kind":"caller","actor":{"kind":"user","id":"ada"}},"archived":false,"status":"idle","runs":0,"createdAt":"2026-10-01T09:02:00.000Z","updatedAt":"2026-10-01T09:04:00.000Z","deletedAt":"2026-10-01T09:04:00.000Z"}'),
  ('thr_review', 'p', 'review', 'issue-1', 0, NULL, 'failed', '2026-10-01T09:03:00.000Z', '2026-10-01T09:13:00.000Z', '{"id":"thr_review","project":"p","agent":"review","key":"issue-1","title":"By review","data":{"agent":"kept","repo":"acme"},"origin":{"kind":"caller","actor":{"kind":"user","id":"ada"}},"archived":false,"status":"failed","runs":4,"createdAt":"2026-10-01T09:03:00.000Z","updatedAt":"2026-10-01T09:13:00.000Z","lastRun":"run_harness"}'),
  ('thr_taken', 'p', 'lint', 'lint:issue-1', 0, NULL, 'idle', '2026-10-01T09:05:00.000Z', '2026-10-01T09:05:00.000Z', '{"id":"thr_taken","project":"p","agent":"lint","key":"lint:issue-1","title":"By lint","origin":{"kind":"caller","actor":{"kind":"user","id":"ada"}},"archived":false,"status":"idle","runs":0,"createdAt":"2026-10-01T09:05:00.000Z","updatedAt":"2026-10-01T09:05:00.000Z"}'),
  ('thr_plain', 'p', 'default', NULL, 0, NULL, 'failed', '2026-10-01T09:14:00.000Z', '2026-10-01T09:18:00.000Z', '{"id":"thr_plain","project":"p","agent":"default","title":"By default","origin":{"kind":"caller","actor":{"kind":"user","id":"ada"}},"archived":false,"status":"failed","runs":2,"createdAt":"2026-10-01T09:14:00.000Z","updatedAt":"2026-10-01T09:18:00.000Z","lastRun":"run_noresult"}'),
  ('thr_nightly', 'p', 'nightly', NULL, 0, NULL, 'waiting_children', '2026-10-01T09:20:00.000Z', '2026-10-01T09:21:00.000Z', '{"id":"thr_nightly","project":"p","agent":"nightly","title":"By nightly","origin":{"kind":"caller","actor":{"kind":"user","id":"ada"}},"archived":false,"status":"waiting_children","runs":1,"createdAt":"2026-10-01T09:20:00.000Z","updatedAt":"2026-10-01T09:21:00.000Z","lastRun":"run_nightly"}'),
  ('thr_looks', 'p', 'lint', NULL, 0, NULL, 'queued', '2026-10-01T09:23:00.000Z', '2026-10-01T09:24:00.000Z', '{"id":"thr_looks","project":"p","agent":"lint","title":"By lint","origin":{"kind":"agent","parentRun":"run_nightly","parentThread":"thr_nightly","rootRun":"run_nightly","depth":1},"archived":false,"status":"queued","runs":1,"createdAt":"2026-10-01T09:23:00.000Z","updatedAt":"2026-10-01T09:24:00.000Z","lastRun":"run_looks"}'),
  ('thr_lead', 'p', 'lead', NULL, 0, NULL, 'waiting_approval', '2026-10-01T09:27:00.000Z', '2026-10-01T09:28:00.000Z', '{"id":"thr_lead","project":"p","agent":"lead","title":"By lead","origin":{"kind":"caller","actor":{"kind":"user","id":"ada"}},"archived":false,"status":"waiting_approval","runs":1,"createdAt":"2026-10-01T09:27:00.000Z","updatedAt":"2026-10-01T09:28:00.000Z","lastRun":"run_lead"}'),
  ('thr_away_a', 'p', 'review@box', NULL, 0, NULL, 'idle', '2026-10-01T09:30:00.000Z', '2026-10-01T09:34:00.000Z', '{"id":"thr_away_a","project":"p","agent":"review@box","title":"By review@box","data":{"machine":"mch_1","agent":"review"},"origin":{"kind":"caller","actor":{"kind":"user","id":"ada"}},"archived":false,"status":"idle","runs":1,"createdAt":"2026-10-01T09:30:00.000Z","updatedAt":"2026-10-01T09:34:00.000Z","lastRun":"run_away_a"}'),
  ('thr_away_b', 'p', 'default@box', NULL, 0, NULL, 'queued', '2026-10-01T09:32:00.000Z', '2026-10-01T09:33:00.000Z', '{"id":"thr_away_b","project":"p","agent":"default@box","title":"By default@box","data":{"machine":"mch_1","agent":"default"},"origin":{"kind":"caller","actor":{"kind":"user","id":"ada"}},"archived":false,"status":"queued","runs":1,"createdAt":"2026-10-01T09:32:00.000Z","updatedAt":"2026-10-01T09:33:00.000Z","lastRun":"run_away_b"}'),
  ('thr_copy', 'p', 'review', NULL, 0, NULL, 'idle', '2026-10-01T09:35:00.000Z', '2026-10-01T09:35:00.000Z', '{"id":"thr_copy","project":"p","agent":"review","title":"By review","origin":{"kind":"caller","actor":{"kind":"user","id":"ada"}},"archived":false,"status":"idle","runs":0,"createdAt":"2026-10-01T09:35:00.000Z","updatedAt":"2026-10-01T09:35:00.000Z","forkedFrom":{"thread":"thr_review","run":"run_review","session":{"model":"codex","id":"s2-copy"}}}');

INSERT INTO runs (id, thread_id, project, agent, state, parent_run, root_run, depth, idempotency_key, supersede_key, gseq, created_at, updated_at, ended_at, doc) VALUES
  ('run_review', 'thr_review', 'p', 'review', 'succeeded', NULL, 'run_review', 0, 'k1', NULL, 6, '2026-10-01T09:06:00.000Z', '2026-10-01T09:07:00.000Z', '2026-10-01T09:07:00.000Z', '{"id":"run_review","gseq":6,"thread":"thr_review","project":"p","agent":"review","state":"succeeded","origin":{"kind":"caller","actor":{"kind":"user","id":"ada"}},"rootRun":"run_review","depth":0,"input":{"kind":"message","text":"Go"},"models":["claude/opus",{"model":"codex","effort":"high"},"gone/x"],"permissions":"auto","idempotencyKey":"k1","modelOptions":{"fastMode":true},"attempts":2,"problems":[],"openRequests":0,"createdAt":"2026-10-01T09:06:00.000Z","updatedAt":"2026-10-01T09:07:00.000Z","startedAt":"2026-10-01T09:07:00.000Z","model":"codex","session":"s2","usageByModel":{"claude/opus":{"inputTokens":10,"outputTokens":1,"cost":{"amount":0.5,"currency":"USD"}},"codex":{"inputTokens":12,"outputTokens":2}},"endedAt":"2026-10-01T09:07:00.000Z","text":"Fine.","output":{"ok":true},"usage":{"inputTokens":22,"outputTokens":3}}'),
  ('run_exhausted', 'thr_review', 'p', 'review', 'failed', NULL, 'run_exhausted', 0, NULL, NULL, 18, '2026-10-01T09:08:00.000Z', '2026-10-01T09:09:00.000Z', '2026-10-01T09:09:00.000Z', '{"id":"run_exhausted","gseq":18,"thread":"thr_review","project":"p","agent":"review","state":"failed","origin":{"kind":"caller","actor":{"kind":"user","id":"ada"}},"rootRun":"run_exhausted","depth":0,"input":{"kind":"message","text":"Go"},"models":["claude/opus"],"permissions":"auto","attempts":0,"problems":[],"openRequests":0,"createdAt":"2026-10-01T09:08:00.000Z","updatedAt":"2026-10-01T09:09:00.000Z","endedAt":"2026-10-01T09:09:00.000Z","error":{"_tag":"ModelsExhausted","attempts":[{"model":"claude/opus","kind":"usage_limit","reason":"claude hit its usage limit.","until":"2026-10-01T12:00:00.000Z"},{"model":"codex","kind":"cooling","reason":"It is cooling."},{"model":"gone/x","kind":"unknown_harness","reason":"Nest does not have it."}],"message":"No model could answer:\n  claude/opus: usage_limit: claude hit its usage limit.\n  codex: cooling: It is cooling.\n  gone/x: unknown_harness: Nest does not have it."}}'),
  ('run_unknown', 'thr_review', 'p', 'review', 'failed', NULL, 'run_unknown', 0, NULL, NULL, 20, '2026-10-01T09:10:00.000Z', '2026-10-01T09:11:00.000Z', '2026-10-01T09:11:00.000Z', '{"id":"run_unknown","gseq":20,"thread":"thr_review","project":"p","agent":"review","state":"failed","origin":{"kind":"caller","actor":{"kind":"user","id":"ada"}},"rootRun":"run_unknown","depth":0,"input":{"kind":"message","text":"Go"},"models":["claude/opus"],"permissions":"auto","attempts":0,"problems":[],"openRequests":0,"createdAt":"2026-10-01T09:10:00.000Z","updatedAt":"2026-10-01T09:11:00.000Z","endedAt":"2026-10-01T09:11:00.000Z","error":{"_tag":"UnknownAgent","agent":"review","known":["lint"],"message":"There is no agent \"review\". Agents: lint."}}'),
  ('run_harness', 'thr_review', 'p', 'review', 'failed', NULL, 'run_harness', 0, NULL, NULL, 22, '2026-10-01T09:12:00.000Z', '2026-10-01T09:13:00.000Z', '2026-10-01T09:13:00.000Z', '{"id":"run_harness","gseq":22,"thread":"thr_review","project":"p","agent":"review","state":"failed","origin":{"kind":"caller","actor":{"kind":"user","id":"ada"}},"rootRun":"run_harness","depth":0,"input":{"kind":"message","text":"Go"},"models":["claude/opus"],"permissions":"auto","attempts":0,"problems":[],"openRequests":0,"createdAt":"2026-10-01T09:12:00.000Z","updatedAt":"2026-10-01T09:13:00.000Z","endedAt":"2026-10-01T09:13:00.000Z","error":{"_tag":"InvalidDispatch","reason":"unknown_harness","agent":"review","model":"gone/x","harness":"gone","issues":"Harnesses: claude.","message":"Model \"gone/x\" names harness \"gone\", which Nest does not have. Harnesses: claude."}}'),
  ('run_plain', 'thr_plain', 'p', 'default', 'succeeded', NULL, 'run_plain', 0, NULL, NULL, 25, '2026-10-01T09:15:00.000Z', '2026-10-01T09:16:00.000Z', '2026-10-01T09:16:00.000Z', '{"id":"run_plain","gseq":25,"thread":"thr_plain","project":"p","agent":"default","state":"succeeded","origin":{"kind":"caller","actor":{"kind":"user","id":"ada"}},"rootRun":"run_plain","depth":0,"input":{"kind":"message","text":"Go"},"models":["pi"],"permissions":"auto","toolkits":{"orchestration":true,"own":{"agents":1}},"attempts":1,"problems":[],"openRequests":0,"createdAt":"2026-10-01T09:15:00.000Z","updatedAt":"2026-10-01T09:16:00.000Z","startedAt":"2026-10-01T09:16:00.000Z","model":"pi","session":"s3","usageByModel":{"pi":{"inputTokens":3,"outputTokens":1}},"endedAt":"2026-10-01T09:16:00.000Z","text":"Hi."}'),
  ('run_noresult', 'thr_plain', 'p', 'default', 'failed', NULL, 'run_noresult', 0, NULL, NULL, 30, '2026-10-01T09:17:00.000Z', '2026-10-01T09:18:00.000Z', '2026-10-01T09:18:00.000Z', '{"id":"run_noresult","gseq":30,"thread":"thr_plain","project":"p","agent":"default","state":"failed","origin":{"kind":"caller","actor":{"kind":"user","id":"ada"}},"rootRun":"run_noresult","depth":0,"input":{"kind":"message","text":"Go"},"models":["pi"],"permissions":"auto","attempts":0,"problems":[],"openRequests":0,"createdAt":"2026-10-01T09:17:00.000Z","updatedAt":"2026-10-01T09:18:00.000Z","endedAt":"2026-10-01T09:18:00.000Z","error":{"_tag":"NoResult","agent":"default","reason":"not_submitted","message":"default gave no valid result, even when reminded: it did not call submit_result."}}'),
  ('run_nightly', 'thr_nightly', 'p', 'nightly', 'waiting_children', NULL, 'run_nightly', 0, NULL, NULL, 34, '2026-10-01T09:21:00.000Z', '2026-10-01T09:25:00.000Z', NULL, '{"id":"run_nightly","gseq":34,"thread":"thr_nightly","project":"p","agent":"nightly","state":"waiting_children","origin":{"kind":"caller","actor":{"kind":"user","id":"ada"}},"rootRun":"run_nightly","depth":0,"input":{"kind":"message","text":"Go"},"models":[],"permissions":"auto","attempts":0,"problems":[],"openRequests":0,"createdAt":"2026-10-01T09:21:00.000Z","updatedAt":"2026-10-01T09:25:00.000Z","startedAt":"2026-10-01T09:22:00.000Z","waiting":{"wait":"w1","mode":"all","targets":["run_looks"]}}'),
  ('run_looks', 'thr_looks', 'p', 'lint', 'queued', 'run_nightly', 'run_nightly', 1, NULL, NULL, 40, '2026-10-01T09:24:00.000Z', '2026-10-01T09:24:00.000Z', NULL, '{"id":"run_looks","gseq":40,"thread":"thr_looks","project":"p","agent":"lint","state":"queued","origin":{"kind":"agent","parentRun":"run_nightly","parentThread":"thr_nightly","rootRun":"run_nightly","depth":1},"parentRun":"run_nightly","rootRun":"run_nightly","depth":1,"input":{"kind":"message","text":"Go"},"models":[{"model":"claude/opus","effort":"low"}],"permissions":"auto","limits":{"maxDepth":2,"maxRuns":8},"ceiling":{"level":"workspace","network":false,"shell":true,"enforce":"strict","permissions":"auto","toolkits":["orchestration","schedules"]},"attempts":0,"problems":[],"openRequests":0,"createdAt":"2026-10-01T09:24:00.000Z","updatedAt":"2026-10-01T09:24:00.000Z"}'),
  ('run_lead', 'thr_lead', 'p', 'lead', 'running', NULL, 'run_lead', 0, NULL, NULL, 43, '2026-10-01T09:28:00.000Z', '2026-10-01T09:29:00.000Z', NULL, '{"id":"run_lead","gseq":43,"thread":"thr_lead","project":"p","agent":"lead","state":"running","origin":{"kind":"caller","actor":{"kind":"user","id":"ada"}},"rootRun":"run_lead","depth":0,"input":{"kind":"message","text":"Go"},"models":["claude/opus"],"permissions":"auto","toolkits":{"orchestration":{"agents":["review","default"],"models":["claude","codex/gpt"],"worktrees":true,"message":"project","maxDepth":3},"schedules":{"scope":"project","agents":["review"],"toolkits":["orchestration"],"maxSchedules":2}},"attempts":2,"problems":[],"openRequests":1,"createdAt":"2026-10-01T09:28:00.000Z","updatedAt":"2026-10-01T09:29:00.000Z","startedAt":"2026-10-01T09:29:00.000Z","model":"claude/opus","session":"s4","resumeInput":{"kind":"children","wait":"w2","mode":"all","settled":[{"run":"run_review","thread":"thr_review","agent":"review","state":"succeeded","text":"Fine."},{"run":"run_nightly","thread":"thr_nightly","agent":"nightly","state":"failed","error":{"message":"No."}},{"run":"run_plain","thread":"thr_plain","agent":"default","state":"succeeded","text":"Hi."}],"running":[]}}'),
  ('run_away_a', 'thr_away_a', 'p', 'review@box', 'succeeded', NULL, 'run_away_a', 0, NULL, NULL, 52, '2026-10-01T09:31:00.000Z', '2026-10-01T09:34:00.000Z', '2026-10-01T09:34:00.000Z', '{"id":"run_away_a","gseq":52,"thread":"thr_away_a","project":"p","agent":"review@box","state":"succeeded","origin":{"kind":"caller","actor":{"kind":"user","id":"ada"}},"rootRun":"run_away_a","depth":0,"input":{"kind":"message","text":"Go"},"models":[],"permissions":"auto","runData":{"title":"There","data":{"repo":"acme"},"model":"claude/opus","effort":"low"},"ceiling":{"level":"workspace","network":false,"shell":true,"enforce":"strict","permissions":"auto","toolkits":["orchestration","schedules"]},"attempts":0,"problems":[],"openRequests":0,"createdAt":"2026-10-01T09:31:00.000Z","updatedAt":"2026-10-01T09:34:00.000Z","startedAt":"2026-10-01T09:34:00.000Z","usage":{"inputTokens":11,"outputTokens":2},"usageByModel":{"claude/opus":{"inputTokens":9,"outputTokens":1},"codex":{"inputTokens":2,"outputTokens":1}},"endedAt":"2026-10-01T09:34:00.000Z","text":"Done there.","output":"Done there."}'),
  ('run_away_b', 'thr_away_b', 'p', 'default@box', 'queued', NULL, 'run_away_b', 0, NULL, NULL, 54, '2026-10-01T09:33:00.000Z', '2026-10-01T09:33:00.000Z', NULL, '{"id":"run_away_b","gseq":54,"thread":"thr_away_b","project":"p","agent":"default@box","state":"queued","origin":{"kind":"caller","actor":{"kind":"user","id":"ada"}},"rootRun":"run_away_b","depth":0,"input":{"kind":"message","text":"Go"},"models":[],"permissions":"auto","runData":{},"ceiling":{"level":"workspace","network":false,"shell":true,"enforce":"strict","permissions":"auto","toolkits":["orchestration","schedules"]},"attempts":0,"problems":[],"openRequests":0,"createdAt":"2026-10-01T09:33:00.000Z","updatedAt":"2026-10-01T09:33:00.000Z"}');

INSERT INTO requests (id, run_id, thread_id, project, kind, status, created_at, doc) VALUES
  ('req_1', 'run_lead', 'thr_lead', 'p', 'approval', 'open', '2026-10-01T09:29:00.000Z', '{"id":"req_1","run":"run_lead","thread":"thr_lead","project":"p","kind":"approval","status":"open","payload":{"kind":"edit","title":"Edit"},"createdAt":"2026-10-01T09:29:00.000Z"}');

INSERT INTO run_waits (run_id, wait_id, mode, fail_fast, timeout_at, doc) VALUES
  ('run_nightly', 'w1', 'any', 0, NULL, '{"run":"run_nightly","wait":"w1","mode":"any","failFast":false,"targets":["run_looks"]}');

INSERT INTO run_wait_targets (target_run, waiter_run) VALUES
  ('run_looks', 'run_nightly');

INSERT INTO schedules (id, project, agent, thread_id, enabled, next_run_at, owner_run, created_at, doc) VALUES
  ('sch_models', 'p', 'review', NULL, 1, NULL, NULL, '2026-10-01T09:00:00.000Z', '{"project":"p","message":"Look","enabled":true,"createdAt":"2026-10-01T09:00:00.000Z","id":"sch_models","agent":"review","every":60000,"models":["claude/opus",{"model":"codex","effort":"low"}],"options":{"effort":"high"},"ceiling":{"level":"workspace","network":false,"shell":true,"enforce":"strict","permissions":"auto","toolkits":["orchestration","schedules"]},"notify":{"thread":"thr_lead","on":"always","ceiling":{"level":"workspace","network":false,"shell":true,"enforce":"strict","permissions":"auto","toolkits":["orchestration","schedules"]}},"toolkits":{"orchestration":{}},"madeBy":{"agent":"lead","run":"run_lead"}}'),
  ('sch_key', 'p', 'lint', NULL, 1, NULL, NULL, '2026-10-01T09:00:00.000Z', '{"project":"p","message":"Look","enabled":true,"createdAt":"2026-10-01T09:00:00.000Z","id":"sch_key","agent":"lint","every":60000,"threadKey":"issue-1","model":"codex/gpt","options":{"effort":"high","fastMode":true}}'),
  ('sch_new', 'p', 'docs', NULL, 1, NULL, NULL, '2026-10-01T09:00:00.000Z', '{"project":"p","message":"Look","enabled":true,"createdAt":"2026-10-01T09:00:00.000Z","id":"sch_new","agent":"docs","every":60000,"threadKey":"issue-1","madeBy":{"agent":"lead","run":"run_lost"}}'),
  ('sch_list', 'p', 'default', NULL, 1, NULL, NULL, '2026-10-01T09:00:00.000Z', '{"project":"p","message":"Look","enabled":true,"createdAt":"2026-10-01T09:00:00.000Z","id":"sch_list","agent":"default","runAt":1,"models":"router"}'),
  ('sch_job', 'p', 'nightly', NULL, 1, NULL, NULL, '2026-10-01T09:00:00.000Z', '{"project":"p","message":"Look","enabled":true,"createdAt":"2026-10-01T09:00:00.000Z","id":"sch_job","agent":"nightly","cron":"0 3 * * *"}');

INSERT INTO workspaces (id, thread_id, project, doc) VALUES
  ('wt_1', 'thr_review', 'p', '{"id":"wt_1","thread":"thr_review","project":"p","agent":"review","kind":"worktree","path":"/w","retain":"thread","details":{"branch":"nest/wt_1"},"createdAt":"2026-10-01T09:00:00.000Z"}');

INSERT INTO follows (id, project, thread_id, state, ended_at, doc) VALUES
  ('fol_1', 'p', 'thr_lead', 'waiting', NULL, '{"id":"fol_1","project":"p","runs":["run_nightly"],"threads":[],"signals":[],"mode":"all","thread":"thr_lead","state":"waiting","heard":[],"ceiling":{"level":"workspace","network":false,"shell":true,"enforce":"strict","permissions":"auto","toolkits":["orchestration","schedules"]},"createdAt":"2026-10-01T09:00:00.000Z"}');

INSERT INTO model_cooldowns (model, until, reason, window) VALUES
  ('claude/*', 4070908800000, 'usage_limit', 'five_hour');

INSERT INTO settings (key, doc) VALUES
  ('models/default', '{"models":["codex/gpt"],"options":{"effort":"high"}}'),
  ('models/router', '{"models":[{"model":"claude/haiku","effort":"low"},"claude","pi/anthropic/claude-haiku"]}'),
  ('favorites', '["codex/gpt","claude"]'),
  ('prices/codex/gpt', '{"input":1,"output":2}');
PRAGMA user_version = 7;
