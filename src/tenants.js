'use strict';

// Tenant logic: lookup/create, encrypted LinkedIn token storage, per-tenant
// password (scrypt) with an .env master key, Telegram linking, and a one-time
// migration that turns pre-existing single-tenant data into the first tenant.
const crypto = require('crypto');
const db = require('./db');

// AES-256-GCM key derived from SESSION_SECRET (no extra env var required).
const ENC_KEY = crypto.scryptSync(String(process.env.SESSION_SECRET || 'dev-secret'), 'li-tenant-enc', 32);

function encrypt(plain) {
  if (plain == null) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', ENC_KEY, iv);
  const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
}
function decrypt(blob) {
  if (!blob) return null;
  try {
    const [ivH, tagH, dataH] = blob.split(':');
    const decipher = crypto.createDecipheriv('aes-256-gcm', ENC_KEY, Buffer.from(ivH, 'hex'));
    decipher.setAuthTag(Buffer.from(tagH, 'hex'));
    return Buffer.concat([decipher.update(Buffer.from(dataH, 'hex')), decipher.final()]).toString('utf8');
  } catch { return null; }
}

// ── Passwords ─────────────────────────────────────────────────────────────────
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return `${salt}:${crypto.scryptSync(pw, salt, 64).toString('hex')}`;
}
function verifyHash(pw, stored) {
  try {
    const [salt, hash] = stored.split(':');
    const test = crypto.scryptSync(pw, salt, 64).toString('hex');
    return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(test, 'hex'));
  } catch { return false; }
}
// A tenant's own password ONLY (no cross-tenant master key — see scripts/reset-password.js
// for locked-out recovery).
function passwordMatches(tenant, input) {
  if (!input || !tenant.password_hash) return false;
  return verifyHash(input, tenant.password_hash);
}
function setPassword(tenantId, pw) {
  return db.updateTenant(tenantId, { password_hash: hashPassword(pw) });
}
function hasOwnPassword(tenant) { return !!tenant.password_hash; }

// ── LinkedIn token (per tenant, encrypted) ────────────────────────────────────
function saveToken(tenantId, { access_token, expires_in, member_urn, member_name }) {
  return db.updateTenant(tenantId, {
    li_token_enc: encrypt(access_token),
    li_access_expires_at: Date.now() + (expires_in || 0) * 1000,
    li_member_urn: member_urn ?? undefined,
    li_member_name: member_name ?? undefined,
  });
}
function clearToken(tenantId) {
  return db.updateTenant(tenantId, { li_token_enc: null, li_access_expires_at: null, li_member_urn: null, li_member_name: null });
}
// Returns a usable access token, or throws NEEDS_RECONNECT (no refresh tokens on non-partner apps).
function accessTokenFor(tenant) {
  if (!tenant.li_token_enc || (tenant.li_access_expires_at && tenant.li_access_expires_at <= Date.now())) {
    const e = new Error('NEEDS_RECONNECT'); e.code = 'NEEDS_RECONNECT'; throw e;
  }
  const tok = decrypt(tenant.li_token_enc);
  if (!tok) { const e = new Error('NEEDS_RECONNECT'); e.code = 'NEEDS_RECONNECT'; throw e; }
  return tok;
}
function connStatus(tenant) {
  const now = Date.now();
  const connected = !!tenant.li_token_enc;
  return {
    connected,
    memberName: tenant.li_member_name,
    memberUrn: tenant.li_member_urn,
    accessExpiresAt: tenant.li_access_expires_at,
    accessExpired: connected && tenant.li_access_expires_at && tenant.li_access_expires_at <= now,
    refreshExpired: connected && tenant.li_access_expires_at && tenant.li_access_expires_at <= now,
  };
}

// ── Telegram linking ──────────────────────────────────────────────────────────
function setChat(tenantId, chatId) { return db.updateTenant(tenantId, { telegram_chat_id: String(chatId) }); }

// ── Creation ──────────────────────────────────────────────────────────────────
const SLUG_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';
function randomSlug(len = 8) {
  const bytes = crypto.randomBytes(len);
  let s = '';
  for (let i = 0; i < len; i++) s += SLUG_ALPHABET[bytes[i] % SLUG_ALPHABET.length];
  return s;
}
function linkCode() { return crypto.randomBytes(6).toString('hex'); }

function create({ name, email, password, slug }) {
  let s = slug || randomSlug();
  while (db.getTenantBySlug(s)) s = randomSlug();
  const t = db.createTenant({
    slug: s, name, email,
    password_hash: password ? hashPassword(password) : null,
    telegram_link_code: linkCode(),
  }, Date.now());
  return t;
}

// ── One-time migration of legacy single-tenant data ───────────────────────────
function migrateLegacyIfNeeded() {
  if (db.tenantCount() > 0) return null;
  const legacyTok = db.legacyTokens();
  const legacyPw = db.legacySetting('password_hash');
  const legacyPosts = db.db.prepare('SELECT COUNT(*) n FROM posts WHERE tenant_id IS NULL').get().n;
  if (!legacyTok && !legacyPw && legacyPosts === 0) return null; // nothing to migrate (fresh install)

  let slug = (process.env.BASE_PATH || '').replace(/^\/+|\/+$/g, '') || 'main';
  const now = Date.now();
  const t = db.createTenant({
    slug,
    name: (legacyTok && legacyTok.member_name) || 'Tenant',
    password_hash: legacyPw || null,
    telegram_link_code: linkCode(),
  }, now);

  const updates = { telegram_chat_id: process.env.TELEGRAM_CHAT_ID ? String(process.env.TELEGRAM_CHAT_ID) : null };
  if (legacyTok && legacyTok.access_token) {
    updates.li_token_enc = encrypt(legacyTok.access_token);
    updates.li_access_expires_at = legacyTok.access_expires_at;
    updates.li_member_urn = legacyTok.member_urn;
    updates.li_member_name = legacyTok.member_name;
  }
  db.updateTenant(t.id, updates);
  db.db.prepare('UPDATE posts SET tenant_id = ? WHERE tenant_id IS NULL').run(t.id);
  console.log(`[migrate] created first tenant "${slug}" from legacy data (${legacyPosts} posts).`);
  return db.getTenantById(t.id);
}

module.exports = {
  passwordMatches, setPassword, hasOwnPassword, hashPassword,
  saveToken, clearToken, accessTokenFor, connStatus,
  setChat, linkCode,
  create, randomSlug, migrateLegacyIfNeeded,
};
