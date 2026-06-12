'use strict';

// One shared Telegram bot for all tenants. Approval prompts go to each tenant's
// own chat; a /start <link_code> deep link maps a chat to a tenant.
const fs = require('fs');
const path = require('path');

const MEDIA_DIR = path.join(__dirname, '..', 'media');

function token() { return process.env.TELEGRAM_BOT_TOKEN; }
function enabled() { return !!token(); }
function apiUrl(method) { return `https://api.telegram.org/bot${token()}/${method}`; }

async function tg(method, payload) {
  const res = await fetch(apiUrl(method), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  const json = await res.json().catch(() => ({}));
  if (!json.ok) throw new Error(`telegram ${method} failed: ${JSON.stringify(json)}`);
  return json.result;
}

async function tgPhoto(chatId, relPath, caption, replyMarkup) {
  const form = new FormData();
  form.set('chat_id', String(chatId));
  form.set('caption', caption);
  form.set('reply_markup', JSON.stringify(replyMarkup));
  form.set('photo', new Blob([fs.readFileSync(path.join(MEDIA_DIR, relPath))]), path.basename(relPath));
  const res = await fetch(apiUrl('sendPhoto'), { method: 'POST', body: form });
  const json = await res.json().catch(() => ({}));
  if (!json.ok) throw new Error(`telegram sendPhoto failed: ${JSON.stringify(json)}`);
  return json.result;
}

function previewText(post) {
  const when = post.scheduled_at ? `Scheduled: ${new Date(post.scheduled_at).toLocaleString('en-GB')}` : 'Post: as soon as approved';
  const recur = post.recurrence ? `\nRepeats: ${post.recurrence}` : '';
  const caption = post.caption ? `\n\n${post.caption}` : '\n\n(no caption)';
  return `📝 New LinkedIn post #${post.id} (${post.media_type})\n${when}${recur}${caption}`;
}
function buttons(postId) {
  return { inline_keyboard: [[
    { text: '✅ Approve', callback_data: `approve:${postId}` },
    { text: '❌ Reject', callback_data: `reject:${postId}` },
  ]] };
}

// Sends an approval request to the tenant's chat. Returns the Telegram message id.
async function sendApprovalRequest(tenant, post) {
  if (!enabled() || !tenant.telegram_chat_id) throw new Error('telegram not linked for tenant');
  const text = previewText(post);
  const markup = buttons(post.id);
  let mediaPaths = []; try { mediaPaths = JSON.parse(post.media_paths || '[]'); } catch { /* */ }
  if ((post.media_type === 'image' || post.media_type === 'multi-image') && mediaPaths.length) {
    try { return (await tgPhoto(tenant.telegram_chat_id, mediaPaths[0], text, markup)).message_id; } catch { /* fall through */ }
  }
  return (await tg('sendMessage', { chat_id: tenant.telegram_chat_id, text, reply_markup: markup })).message_id;
}

async function answerCallback(callbackId, text) {
  try { await tg('answerCallbackQuery', { callback_query_id: callbackId, text }); } catch { /* */ }
}
async function editDecision(chatId, messageId, hadPhoto, summary) {
  const method = hadPhoto ? 'editMessageCaption' : 'editMessageText';
  const field = hadPhoto ? 'caption' : 'text';
  try { await tg(method, { chat_id: chatId, message_id: messageId, [field]: summary }); } catch { /* */ }
}
async function notify(tenant, text) {
  if (!enabled() || !tenant || !tenant.telegram_chat_id) return;
  try { await tg('sendMessage', { chat_id: tenant.telegram_chat_id, text }); } catch { /* */ }
}
async function sendTo(chatId, text) {
  if (!enabled()) return;
  try { await tg('sendMessage', { chat_id: chatId, text }); } catch { /* */ }
}

// approve:123 / reject:123 button tap
function parseCallback(update) {
  const cq = update && update.callback_query;
  if (!cq || !cq.data) return null;
  const [action, idStr] = cq.data.split(':');
  if (!['approve', 'reject'].includes(action)) return null;
  return {
    action, postId: Number(idStr), callbackId: cq.id,
    messageId: cq.message && cq.message.message_id,
    chatId: cq.message && cq.message.chat && cq.message.chat.id,
    hadPhoto: !!(cq.message && cq.message.photo),
  };
}
// "/start <link_code>" deep link → link this chat to a tenant
function parseStart(update) {
  const m = update && update.message;
  if (!m || !m.text || !m.text.startsWith('/start')) return null;
  const parts = m.text.split(/\s+/);
  return { chatId: m.chat.id, linkCode: parts[1] || null };
}

async function setWebhook(publicBaseUrl, secret) {
  if (!enabled()) return;
  await tg('setWebhook', {
    url: `${publicBaseUrl.replace(/\/$/, '')}/tg/webhook`,
    allowed_updates: ['message', 'callback_query'],
    secret_token: secret,
  });
}

module.exports = { enabled, sendApprovalRequest, answerCallback, editDecision, notify, sendTo, parseCallback, parseStart, setWebhook };
