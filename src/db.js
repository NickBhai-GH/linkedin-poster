'use strict';

const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

const DATA_DIR = path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new Database(path.join(DATA_DIR, 'app.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS tenants (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    slug               TEXT UNIQUE NOT NULL,
    name               TEXT,
    email              TEXT,
    password_hash      TEXT,
    status             TEXT NOT NULL DEFAULT 'active', -- active | suspended
    timezone           TEXT,                           -- IANA tz for scheduling; null = not set yet
    -- LinkedIn (token stored encrypted)
    li_token_enc       TEXT,
    li_member_urn      TEXT,
    li_member_name     TEXT,
    li_access_expires_at INTEGER,
    -- Telegram
    telegram_chat_id   TEXT,
    telegram_link_code TEXT,
    created_at         INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS posts (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id        INTEGER,
    caption          TEXT NOT NULL DEFAULT '',
    media_paths      TEXT NOT NULL DEFAULT '[]',
    media_type       TEXT NOT NULL DEFAULT 'text',
    status           TEXT NOT NULL DEFAULT 'draft',
    scheduled_at     INTEGER,
    recurrence       TEXT,
    retry_count      INTEGER NOT NULL DEFAULT 0,
    linkedin_post_urn TEXT,
    error            TEXT,
    tg_message_id    INTEGER,
    created_at       INTEGER NOT NULL,
    updated_at       INTEGER NOT NULL,
    posted_at        INTEGER
  );

  -- Legacy single-tenant tables (kept only so we can migrate old data into a tenant).
  CREATE TABLE IF NOT EXISTS tokens (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    access_token TEXT, refresh_token TEXT, access_expires_at INTEGER,
    refresh_expires_at INTEGER, member_urn TEXT, member_name TEXT, updated_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS settings ( key TEXT PRIMARY KEY, value TEXT );
`);

// Backfill: ensure posts.tenant_id column exists on pre-existing DBs, THEN index it.
const postCols = db.prepare('PRAGMA table_info(posts)').all().map((c) => c.name);
if (!postCols.includes('tenant_id')) {
  db.exec('ALTER TABLE posts ADD COLUMN tenant_id INTEGER');
}
db.exec('CREATE INDEX IF NOT EXISTS idx_posts_tenant ON posts (tenant_id, status, scheduled_at)');

// Backfill: ensure tenants.timezone exists on pre-existing DBs.
const tenantCols = db.prepare('PRAGMA table_info(tenants)').all().map((c) => c.name);
if (!tenantCols.includes('timezone')) db.exec('ALTER TABLE tenants ADD COLUMN timezone TEXT');

// ── Tenant queries ────────────────────────────────────────────────────────────
const tenantStmts = {
  bySlug: db.prepare('SELECT * FROM tenants WHERE slug = ?'),
  byId: db.prepare('SELECT * FROM tenants WHERE id = ?'),
  byChat: db.prepare('SELECT * FROM tenants WHERE telegram_chat_id = ?'),
  byLinkCode: db.prepare('SELECT * FROM tenants WHERE telegram_link_code = ?'),
  all: db.prepare('SELECT * FROM tenants ORDER BY created_at ASC'),
  count: db.prepare('SELECT COUNT(*) n FROM tenants'),
};
function getTenantBySlug(slug) { return tenantStmts.bySlug.get(slug) || null; }
function getTenantById(id) { return tenantStmts.byId.get(id) || null; }
function getTenantByChat(chatId) { return tenantStmts.byChat.get(String(chatId)) || null; }
function getTenantByLinkCode(code) { return tenantStmts.byLinkCode.get(code) || null; }
function listTenants() { return tenantStmts.all.all(); }
function tenantCount() { return tenantStmts.count.get().n; }

function createTenant(t, now) {
  const info = db.prepare(`
    INSERT INTO tenants (slug, name, email, password_hash, status, telegram_link_code, created_at)
    VALUES (@slug, @name, @email, @password_hash, 'active', @telegram_link_code, @created_at)
  `).run({
    slug: t.slug,
    name: t.name ?? null,
    email: t.email ?? null,
    password_hash: t.password_hash ?? null,
    telegram_link_code: t.telegram_link_code ?? null,
    created_at: now,
  });
  return getTenantById(info.lastInsertRowid);
}

function updateTenant(id, fields) {
  const allowed = ['name', 'email', 'password_hash', 'status', 'timezone', 'li_token_enc', 'li_member_urn',
    'li_member_name', 'li_access_expires_at', 'telegram_chat_id', 'telegram_link_code'];
  const sets = [];
  const params = { id };
  for (const k of allowed) if (k in fields) { sets.push(`${k} = @${k}`); params[k] = fields[k]; }
  if (!sets.length) return getTenantById(id);
  db.prepare(`UPDATE tenants SET ${sets.join(', ')} WHERE id = @id`).run(params);
  return getTenantById(id);
}

// ── Post queries (tenant-scoped) ──────────────────────────────────────────────
function createPost(tenantId, p, now) {
  const info = db.prepare(`
    INSERT INTO posts (tenant_id, caption, media_paths, media_type, status, scheduled_at, recurrence, created_at, updated_at)
    VALUES (@tenant_id, @caption, @media_paths, @media_type, @status, @scheduled_at, @recurrence, @created_at, @updated_at)
  `).run({
    tenant_id: tenantId,
    caption: p.caption ?? '',
    media_paths: JSON.stringify(p.media_paths ?? []),
    media_type: p.media_type ?? 'text',
    status: p.status ?? 'draft',
    scheduled_at: p.scheduled_at ?? null,
    recurrence: p.recurrence ?? null,
    created_at: now,
    updated_at: now,
  });
  return getPost(info.lastInsertRowid);
}

function getPost(id) { return db.prepare('SELECT * FROM posts WHERE id = ?').get(id) || null; }

function listPosts(tenantId) {
  return db.prepare(`SELECT * FROM posts WHERE tenant_id = ?
    ORDER BY COALESCE(scheduled_at, created_at) DESC, id DESC`).all(tenantId);
}

// Queued + due, across ALL tenants (scheduler resolves the tenant per post).
function duePosts(now) {
  return db.prepare(`SELECT * FROM posts
    WHERE status = 'queued' AND (scheduled_at IS NULL OR scheduled_at <= ?)
    ORDER BY COALESCE(scheduled_at, created_at) ASC`).all(now);
}

function updatePost(id, fields, now) {
  const allowed = ['caption', 'media_paths', 'media_type', 'status', 'scheduled_at',
    'recurrence', 'retry_count', 'linkedin_post_urn', 'error', 'tg_message_id', 'posted_at'];
  const sets = [];
  const params = { id, updated_at: now ?? Date.now() };
  for (const k of allowed) if (k in fields) {
    sets.push(`${k} = @${k}`);
    params[k] = k === 'media_paths' && Array.isArray(fields[k]) ? JSON.stringify(fields[k]) : fields[k];
  }
  sets.push('updated_at = @updated_at');
  db.prepare(`UPDATE posts SET ${sets.join(', ')} WHERE id = @id`).run(params);
  return getPost(id);
}

function deletePost(id) { db.prepare('DELETE FROM posts WHERE id = ?').run(id); }

// ── Legacy accessors (used by migration only) ─────────────────────────────────
function legacyTokens() { return db.prepare('SELECT * FROM tokens WHERE id = 1').get() || null; }
function legacySetting(key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : null;
}

module.exports = {
  db,
  getTenantBySlug, getTenantById, getTenantByChat, getTenantByLinkCode,
  listTenants, tenantCount, createTenant, updateTenant,
  createPost, getPost, listPosts, duePosts, updatePost, deletePost,
  legacyTokens, legacySetting,
};
