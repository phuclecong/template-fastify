/**
 * Drizzle schema root.
 *
 * Mirrors the final PostgreSQL shape produced by the FastAPI/Alembic history:
 * users, roles, user_roles, tasks, sessions, and password_reset_tokens. Keeping
 * this module as the single schema entry point means drizzle-kit, the ORM
 * client, and tests pick up the tables without rewiring.
 */
export * from './password-reset-tokens.js';
export * from './roles.js';
export * from './sessions.js';
export * from './tasks.js';
export * from './user-roles.js';
export * from './users.js';
