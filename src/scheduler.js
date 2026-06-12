'use strict';

// Cron worker: publishes queued+due posts across ALL tenants, with retry cap + recurrence.
// Pure scheduler — no approval gate. Reconnect-needed surfaces as a failed post / dashboard banner.
const cron = require('node-cron');
const db = require('./db');
const posts = require('./posts');
const tenants = require('./tenants');

const MAX_RETRIES = 3;
const inFlight = new Set();
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

function nextOccurrence(recurrence, fromMs) {
  if (!recurrence) return null;
  const from = new Date(fromMs);
  if (recurrence === 'daily') return fromMs + 24 * 60 * 60 * 1000;
  if (recurrence.startsWith('every:')) {
    const mins = parseInt(recurrence.slice('every:'.length), 10);
    return Number.isFinite(mins) && mins > 0 ? fromMs + mins * 60 * 1000 : null;
  }
  if (recurrence.startsWith('weekly:')) {
    const wanted = recurrence.slice('weekly:'.length).split(',')
      .map((d) => DAYS.indexOf(d.trim().toLowerCase())).filter((i) => i >= 0);
    if (!wanted.length) return null;
    for (let add = 1; add <= 7; add++) {
      const cand = new Date(from.getTime() + add * 86400000);
      if (wanted.includes(cand.getDay())) { cand.setHours(from.getHours(), from.getMinutes(), 0, 0); return cand.getTime(); }
    }
  }
  return null;
}

async function publishOne(post) {
  if (inFlight.has(post.id)) return post;
  inFlight.add(post.id);
  try {
    const tenant = db.getTenantById(post.tenant_id);
    if (!tenant) throw new Error('tenant missing');
    const token = tenants.accessTokenFor(tenant);      // throws NEEDS_RECONNECT
    const author = tenant.li_member_urn;
    const mediaPaths = JSON.parse(post.media_paths || '[]');
    const { urn } = await posts.uploadAndPublish({ token, author, caption: post.caption, mediaPaths });
    const now = Date.now();
    const updated = db.updatePost(post.id, { status: 'posted', linkedin_post_urn: urn, error: null, posted_at: now }, now);

    if (post.recurrence) {
      const next = nextOccurrence(post.recurrence, post.scheduled_at || now);
      if (next) db.createPost(post.tenant_id, {
        caption: post.caption, media_paths: mediaPaths, media_type: post.media_type,
        status: 'queued', scheduled_at: next, recurrence: post.recurrence,
      }, now);
    }
    return updated;
  } catch (err) {
    const now = Date.now();
    const needsReconnect = err && (err.code === 'NEEDS_RECONNECT' || /NEEDS_RECONNECT/.test(err.message));
    const retry = (post.retry_count || 0) + 1;
    if (needsReconnect) return db.updatePost(post.id, { status: 'failed', error: 'NEEDS_RECONNECT', retry_count: retry }, now);
    if (retry >= MAX_RETRIES) return db.updatePost(post.id, { status: 'failed', error: err.message, retry_count: retry }, now);
    return db.updatePost(post.id, { error: err.message, retry_count: retry }, now); // stays queued, retries next tick
  } finally {
    inFlight.delete(post.id);
  }
}

async function publishNow(postId) {
  const post = db.getPost(postId);
  if (!post) throw new Error('post not found');
  return publishOne(post);
}

async function tick() {
  for (const post of db.duePosts(Date.now())) await publishOne(post);
}

function start() {
  cron.schedule('* * * * *', () => { tick().catch((e) => console.error('scheduler tick error', e)); });
  console.log('[scheduler] started (every minute)');
}

module.exports = { start, tick, publishNow, publishOne, nextOccurrence };
