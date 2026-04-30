// src/lib/redis.js
// Client Redis/Memurai partagé par tout le backend.
//
// Si Redis est absent, bascule automatiquement sur un cache en mémoire
// avec sémantique TTL identique. Tout le reste du code (paperclip, approvals,
// memory-engine, …) fonctionne sans Redis.

import { createClient } from 'redis';

const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';
const REDIS_DISABLE = process.env.REDIS_DISABLE === '1' || process.env.REDIS_DISABLE === 'true';

// ─── In-memory fallback (TTL respecté) ────────────────────────────────────────

const _mem = new Map(); // key -> { value: string, expiresAt: number|null }

function memGet(key) {
  const e = _mem.get(key);
  if (!e) return null;
  if (e.expiresAt && Date.now() > e.expiresAt) {
    _mem.delete(key);
    return null;
  }
  return e.value;
}
function memSet(key, value, ttlSeconds) {
  const expiresAt = ttlSeconds && ttlSeconds > 0 ? Date.now() + ttlSeconds * 1000 : null;
  _mem.set(key, { value, expiresAt });
}
function memDel(key) {
  _mem.delete(key);
}

// Periodic cleanup so we don't leak memory
setInterval(() => {
  const now = Date.now();
  for (const [k, e] of _mem) {
    if (e.expiresAt && now > e.expiresAt) _mem.delete(k);
  }
}, 60_000).unref?.();

// ─── État Redis partagé ──────────────────────────────────────────────────────

let _redisAvailable = false;
let _retryCount = 0;

function makeClient(name) {
  const client = createClient({
    url: REDIS_URL,
    socket: {
      reconnectStrategy: (retries) => {
        if (retries >= 3) {
          if (_redisAvailable) {
            console.warn(`[Redis:${name}] connexion perdue — fallback in-memory.`);
          }
          _redisAvailable = false;
          return false;
        }
        return Math.min(retries * 1000, 5000);
      },
    },
  });
  client.on('error', err => {
    if (_retryCount++ % 50 === 0) {
      console.warn(`[Redis:${name}] ${err.message || 'indisponible'} — cache in-memory utilisé.`);
    }
    _redisAvailable = false;
  });
  client.on('ready', () => {
    _retryCount = 0;
    _redisAvailable = true;
    console.log(`[Redis:${name}] connecté → ${REDIS_URL}`);
  });
  client.on('end', () => {
    _redisAvailable = false;
  });
  return client;
}

export const pub = REDIS_DISABLE ? null : makeClient('pub');
export const sub = REDIS_DISABLE ? null : makeClient('sub');

// ─── Helpers cache (Redis si dispo, sinon in-memory) ─────────────────────────

export async function cacheGet(key) {
  if (_redisAvailable && pub) {
    try {
      const raw = await pub.get(key);
      if (raw == null) return null;
      try { return JSON.parse(raw); } catch { return null; }
    } catch {
      // Fall through to in-memory
    }
  }
  const raw = memGet(key);
  if (raw == null) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

export async function cacheSet(key, value, ttlSeconds = 5) {
  const json = JSON.stringify(value);
  if (_redisAvailable && pub) {
    try {
      if (ttlSeconds > 0) await pub.set(key, json, { EX: ttlSeconds });
      else await pub.set(key, json);
      return;
    } catch {
      // Fall through
    }
  }
  memSet(key, json, ttlSeconds);
}

export async function cacheDel(key) {
  if (_redisAvailable && pub) {
    try { await pub.del(key); } catch { /* ignore */ }
  }
  memDel(key);
}

export async function connectRedis() {
  if (REDIS_DISABLE) {
    console.log('[Redis] désactivé (REDIS_DISABLE=1) — cache in-memory.');
    return;
  }
  try {
    await pub.connect();
    await sub.connect();
  } catch (err) {
    console.warn(`[Redis] connexion impossible (${err.message}) — fallback in-memory activé.`);
    _redisAvailable = false;
  }
}

export function isRedisAvailable() {
  return _redisAvailable;
}
