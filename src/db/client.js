// src/db/client.js
//
// PostgreSQL pool with in-memory fallback (pg-mem).
//
// Quand DATABASE_URL est défini : pool node-postgres réel.
// Sinon : pg-mem (PostgreSQL en mémoire JS pur, schéma minimal créé au boot)
// → tâches, modèles, mémoire, etc. sont persistés *pendant* la session.
// La persistence disparaît au redémarrage du serveur. Pour de la vraie
// persistance, configure DATABASE_URL et lance docker-compose.

import pg from 'pg';

const { Pool } = pg;
const HAS_DB = Boolean(process.env.DATABASE_URL);

// ─── Mode 1 : Postgres réel ──────────────────────────────────────────────────

let pool;

if (HAS_DB) {
  pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    min: 2,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
  pool.on('error', (err) => {
    console.error('[DB] Erreur sur connexion idle :', err.message);
  });
} else {
  // ─── Mode 2 : pg-mem fallback ─────────────────────────────────────────────
  console.warn('[DB] DATABASE_URL absent — pg-mem (in-memory) activé. Données éphémères.');

  const { newDb } = await import('pg-mem');
  const memDb = newDb({ autoCreateForeignKeyIndices: true });
  // Stub timestamp/now functions and other PG-specific bits
  memDb.public.registerFunction({
    name: 'now',
    returns: { name: 'timestamp' },
    implementation: () => new Date(),
    impure: true,
  });
  // Bootstrap minimal schema matching what server.mjs queries expect
  memDb.public.none(`
    CREATE TABLE IF NOT EXISTS tasks (
      id              TEXT PRIMARY KEY,
      titre           TEXT,
      modele_id       TEXT,
      statut          TEXT DEFAULT 'planned',
      agent           TEXT DEFAULT 'main',
      skill_name      TEXT,
      instructions    TEXT,
      scheduled_at    TIMESTAMPTZ,
      created_at      TIMESTAMPTZ DEFAULT NOW(),
      updated_at      TIMESTAMPTZ DEFAULT NOW(),
      completed_at    TIMESTAMPTZ,
      tokens_in       INTEGER DEFAULT 0,
      tokens_out      INTEGER DEFAULT 0,
      cout            NUMERIC DEFAULT 0,
      result_text     TEXT,
      output_files    JSONB
    );

    CREATE TABLE IF NOT EXISTS task_activities (
      id         SERIAL PRIMARY KEY,
      task_id    TEXT,
      type       TEXT,
      label      TEXT,
      message    TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS task_executions (
      id                SERIAL PRIMARY KEY,
      task_id           TEXT,
      statut            TEXT,
      started_at        TIMESTAMPTZ DEFAULT NOW(),
      duration          INTEGER,
      tokens_in         INTEGER DEFAULT 0,
      tokens_out        INTEGER DEFAULT 0,
      prompt_tokens     INTEGER DEFAULT 0,
      completion_tokens INTEGER DEFAULT 0,
      cout              NUMERIC DEFAULT 0,
      exit_code         INTEGER,
      stdout            TEXT,
      created_at        TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS modeles (
      id              TEXT PRIMARY KEY,
      name            TEXT,
      nom             TEXT,
      description     TEXT,
      instructions    TEXT,
      skill_name      TEXT,
      agent           TEXT DEFAULT 'main',
      canal           TEXT,
      destinataire    TEXT,
      llm_model       TEXT,
      disable_pre_instructions BOOLEAN DEFAULT false,
      execution_count INTEGER DEFAULT 0,
      created_at      TIMESTAMPTZ DEFAULT NOW(),
      updated_at      TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS recurrences (
      id        TEXT PRIMARY KEY,
      name      TEXT,
      cron_expr TEXT,
      human     TEXT,
      timezone  TEXT DEFAULT 'UTC',
      modele_id TEXT,
      llm_model TEXT,
      active    BOOLEAN DEFAULT true,
      next_run  TIMESTAMPTZ,
      last_run  TIMESTAMPTZ,
      run_count INTEGER DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS memory (
      id         TEXT PRIMARY KEY,
      filename   TEXT,
      content    TEXT,
      type       TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS api_keys (
      provider        TEXT PRIMARY KEY,
      encrypted_value TEXT,
      updated_at      TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS quotas (
      modele     TEXT PRIMARY KEY,
      used       NUMERIC DEFAULT 0,
      limit_val  NUMERIC,
      cost       NUMERIC DEFAULT 0,
      is_local   BOOLEAN DEFAULT false
    );

    CREATE TABLE IF NOT EXISTS audit_log (
      id          SERIAL PRIMARY KEY,
      timestamp   TIMESTAMPTZ DEFAULT NOW(),
      session_id  TEXT,
      event_type  TEXT,
      resource    TEXT,
      resource_id TEXT,
      payload     JSONB
    );
  `);

  const { Pool: PgMemPool } = memDb.adapters.createPg();
  pool = new PgMemPool();
  console.log('[DB] pg-mem prêt — schéma minimal initialisé.');
}

export async function checkConnection() {
  if (!HAS_DB) {
    console.log('[DB] Mode pg-mem (in-memory) — persistance jusqu\'au redémarrage.');
    return;
  }
  const client = await pool.connect();
  try {
    await client.query('SELECT 1');
    console.log('[DB] Connexion PostgreSQL établie.');
  } finally {
    client.release();
  }
}

export default pool;
