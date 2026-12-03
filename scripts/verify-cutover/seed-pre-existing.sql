-- Representative pre-existing data for cutover verification.
--
-- This mirrors what a real Supabase database would already contain after the
-- FastAPI/Alembic history: the two System Roles (inserted by migration
-- 8d6f4c2a1b90), live Users with Role sets, Deleted rows, a Session, and Tasks
-- across every status. It is synthetic data only: no production rows, emails,
-- tokens, or password hashes. The password hash is supplied by the caller via
-- the psql variable `password_hash` (one Argon2id hash, verifiable by both the
-- FastAPI and Fastify implementations).
--
-- Invoke with:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -v password_hash="$HASH" \
--     -f scripts/verify-cutover/seed-pre-existing.sql

BEGIN;

-- Live Users. ids are deterministic UUID v4 strings so verification can assert
-- their survival without depending on generated values.
INSERT INTO users
  (id, name, email, hashed_password, created_at, updated_at,
   created_by, updated_by, deleted_by, deleted_at, password_version, google_sub)
VALUES
  ('a0000000-0000-4000-8000-000000000001', 'Ada Admin', 'admin@example.com',
   :'password_hash', '2025-01-02T03:04:05Z', '2025-01-02T03:04:05Z',
   NULL, NULL, NULL, NULL, 0, NULL),
  ('a0000000-0000-4000-8000-000000000002', 'Ada Lovelace', 'ada@example.com',
   :'password_hash', '2025-02-03T04:05:06Z', '2025-02-03T04:05:06Z',
   NULL, NULL, NULL, NULL, 0, NULL),
  ('a0000000-0000-4000-8000-000000000003', 'Grace Hopper', 'grace@example.com',
   :'password_hash', '2025-03-04T05:06:07Z', '2025-03-04T05:06:07Z',
   NULL, NULL, NULL, NULL, 0, NULL),
  ('a0000000-0000-4000-8000-000000000004', 'Deleted User', 'deleted@example.com',
   :'password_hash', '2025-04-05T06:07:08Z', '2025-04-05T06:07:08Z',
   NULL, NULL, 'a0000000-0000-4000-8000-000000000001', '2025-05-06T07:08:09Z', 0, NULL);

-- Custom Roles (the System Roles already exist from the Alembic seed).
INSERT INTO roles
  (id, title, description, status, created_at, updated_at,
   created_by, updated_by, deleted_by, deleted_at)
VALUES
  ('rol_11111111-1111-4111-8111-111111111111', 'Engineering',
   'Builds and operates the platform.', 'active',
   '2025-01-10T00:00:00Z', '2025-01-10T00:00:00Z',
   'a0000000-0000-4000-8000-000000000001',
   'a0000000-0000-4000-8000-000000000001', NULL, NULL),
  ('rol_22222222-2222-4222-8222-222222222222', 'Contractors',
   'Short-term collaborators.', 'inactive',
   '2025-01-11T00:00:00Z', '2025-01-11T00:00:00Z',
   'a0000000-0000-4000-8000-000000000001',
   'a0000000-0000-4000-8000-000000000001', NULL, NULL),
  ('rol_33333333-3333-4333-8333-333333333333', 'Legacy',
   'Retired role, kept as a Deleted row.', 'active',
   '2025-01-12T00:00:00Z', '2025-01-12T00:00:00Z',
   'a0000000-0000-4000-8000-000000000001',
   'a0000000-0000-4000-8000-000000000001',
   'a0000000-0000-4000-8000-000000000001', '2025-06-01T00:00:00Z');

-- Role sets. The Deleted User keeps its membership (soft delete preserves it).
INSERT INTO user_roles (user_id, role_id) VALUES
  ('a0000000-0000-4000-8000-000000000001', 'rol_admin'),
  ('a0000000-0000-4000-8000-000000000002', 'rol_member'),
  ('a0000000-0000-4000-8000-000000000002', 'rol_11111111-1111-4111-8111-111111111111'),
  ('a0000000-0000-4000-8000-000000000003', 'rol_member'),
  ('a0000000-0000-4000-8000-000000000004', 'rol_member');

-- One active Session belonging to Ada. The token hash is synthetic.
INSERT INTO sessions
  (id, user_id, refresh_token_hash, previous_refresh_token_hash,
   created_at, expires_at, revoked_at)
VALUES
  ('c0000000-0000-4000-8000-000000000001',
   'a0000000-0000-4000-8000-000000000002',
   repeat('a', 64), NULL,
   '2025-07-01T00:00:00Z', '2099-01-01T00:00:00Z', NULL);

-- Tasks across the lifecycle, including a Deleted Task and one unassigned Task.
INSERT INTO tasks
  (id, title, description, status, previous_status, priority, assignee_id,
   due_date, created_at, updated_at, created_by, updated_by, deleted_by, deleted_at)
VALUES
  ('b0000000-0000-4000-8000-000000000001', 'Write migration plan',
   'Port the API behind the frozen contract.', 'done', NULL, 'high',
   'a0000000-0000-4000-8000-000000000001', '2026-01-15T00:00:00Z',
   '2025-12-01T00:00:00Z', '2025-12-05T00:00:00Z',
   'a0000000-0000-4000-8000-000000000001',
   'a0000000-0000-4000-8000-000000000001', NULL, NULL),
  ('b0000000-0000-4000-8000-000000000002', 'Audit roles',
   'Check System Role protection.', 'todo', NULL, 'low',
   'a0000000-0000-4000-8000-000000000003', '2026-02-01T00:00:00Z',
   '2025-12-02T00:00:00Z', '2025-12-02T00:00:00Z',
   'a0000000-0000-4000-8000-000000000001',
   'a0000000-0000-4000-8000-000000000001', NULL, NULL),
  ('b0000000-0000-4000-8000-000000000003', 'Blocked task',
   'Waiting on an external review.', 'blocked', 'todo', NULL,
   'a0000000-0000-4000-8000-000000000002', NULL,
   '2025-12-03T00:00:00Z', '2025-12-03T00:00:00Z', NULL, NULL, NULL, NULL),
  ('b0000000-0000-4000-8000-000000000004', 'Overdue task',
   'Should count as open and overdue.', 'in-progress', NULL, 'medium',
   'a0000000-0000-4000-8000-000000000002', '2020-01-01T00:00:00Z',
   '2025-12-04T00:00:00Z', '2025-12-04T00:00:00Z',
   'a0000000-0000-4000-8000-000000000001',
   'a0000000-0000-4000-8000-000000000001', NULL, NULL),
  ('b0000000-0000-4000-8000-000000000005', 'Deleted task',
   'Must never appear in lists or aggregates.', 'todo', NULL, 'high',
   'a0000000-0000-4000-8000-000000000001', NULL,
   '2025-12-05T00:00:00Z', '2025-12-05T00:00:00Z',
   'a0000000-0000-4000-8000-000000000001',
   'a0000000-0000-4000-8000-000000000001',
   'a0000000-0000-4000-8000-000000000001', '2025-12-06T00:00:00Z'),
  ('b0000000-0000-4000-8000-000000000006', 'Unassigned task',
   'Feeds the Unassigned dashboard bucket.', 'todo', NULL, NULL,
   NULL, NULL,
   '2025-12-07T00:00:00Z', '2025-12-07T00:00:00Z', NULL, NULL, NULL, NULL);

COMMIT;
