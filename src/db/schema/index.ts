/**
 * Drizzle schema root.
 *
 * The mirrored tables (users, sessions, roles, user_roles, tasks,
 * password_reset_tokens) are added by the database ticket. Keeping this module
 * as the single schema entry point means drizzle-kit, the ORM client, and tests
 * all pick up new tables without rewiring.
 */
export {};
