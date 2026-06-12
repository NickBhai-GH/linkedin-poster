'use strict';

// Uploads a local file to LinkedIn and returns the asset URN. Tenant-scoped:
// every function takes the tenant's access `token` explicitly.
//   image -> urn:li:image  | document(PDF) -> urn:li:document | video -> urn:li:video
const fs = require('fs');
const path = require('path');

const REST = 'https://api.linkedin.com/rest';
const MEDIA_DIR = path.join(__dirname, '..', 'media');

function apiVersion() { return process.env.LINKEDIN_VERSION || '202605'; }

function jsonHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    'LinkedIn-Version': apiVersion(),
    'X-Restli-Protocol-Version': '2.0.0',
    'Content-Type': 'application/json',
  };
}

function abs(relPath) { return path.join(MEDIA_DIR, relPath); }

function classify(relPath) {
  const ext = path.extname(relPath).toLowerCase();
  if (['.jpg', '.jpeg', '.png', '.gif', '.webp'].includes(ext)) return 'image';
  if (ext === '.pdf') return 'document';
  if (['.mp4', '.mov', '.m4v', '.webm', '.avi'].includes(ext)) return 'video';
  return 'unknown';
}

async function initializeUpload(kind, ownerUrn, token, extra = {}) {
  const res = await fetch(`${REST}/${kind}?action=initializeUpload`, {
    method: 'POST', headers: jsonHeaders(token),
    body: JSON.stringify({ initializeUploadRequest: { owner: ownerUrn, ...extra } }),
  });
  if (!res.ok) throw new Error(`initializeUpload(${kind}) failed (${res.status}): ${await res.text()}`);
  return (await res.json()).value;
}

async function putBytes(uploadUrl, buf, token) {
  const res = await fetch(uploadUrl, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' },
    body: buf,
  });
  if (!res.ok && res.status !== 201) throw new Error(`upload PUT failed (${res.status}): ${await res.text()}`);
  return res;
}

async function uploadImage(relPath, ownerUrn, token) {
  const value = await initializeUpload('images', ownerUrn, token);
  await putBytes(value.uploadUrl, fs.readFileSync(abs(relPath)), token);
  return value.image;
}

async function uploadDocument(relPath, ownerUrn, token) {
  const value = await initializeUpload('documents', ownerUrn, token);
  await putBytes(value.uploadUrl, fs.readFileSync(abs(relPath)), token);
  return value.document;
}

async function uploadVideo(relPath, ownerUrn, token) {
  const fullPath = abs(relPath);
  const { size } = fs.statSync(fullPath);
  const value = await initializeUpload('videos', ownerUrn, token, {
    fileSizeBytes: size, uploadCaptions: false, uploadThumbnail: false,
  });
  const fd = fs.openSync(fullPath, 'r');
  const uploadedPartIds = [];
  try {
    for (const inst of value.uploadInstructions) {
      const len = inst.lastByte - inst.firstByte + 1;
      const chunk = Buffer.alloc(len);
      fs.readSync(fd, chunk, 0, len, inst.firstByte);
      const res = await fetch(inst.uploadUrl, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' },
        body: chunk,
      });
      if (!res.ok && res.status !== 201) throw new Error(`video chunk PUT failed (${res.status}): ${await res.text()}`);
      const etag = res.headers.get('etag');
      if (!etag) throw new Error('video chunk upload returned no ETag');
      uploadedPartIds.push(etag.replaceAll('"', ''));
    }
  } finally { fs.closeSync(fd); }

  const finRes = await fetch(`${REST}/videos?action=finalizeUpload`, {
    method: 'POST', headers: jsonHeaders(token),
    body: JSON.stringify({ finalizeUploadRequest: { video: value.video, uploadToken: value.uploadToken || '', uploadedPartIds } }),
  });
  if (!finRes.ok) throw new Error(`finalizeUpload(video) failed (${finRes.status}): ${await finRes.text()}`);
  await waitForVideoReady(value.video, token);
  return value.video;
}

async function waitForVideoReady(videoUrn, token, { tries = 30, intervalMs = 5000 } = {}) {
  const encoded = encodeURIComponent(videoUrn);
  for (let i = 0; i < tries; i++) {
    const res = await fetch(`${REST}/videos/${encoded}`, { headers: jsonHeaders(token) });
    if (res.ok) {
      const body = await res.json();
      const st = body.status || (body.value && body.value.status);
      if (st === 'AVAILABLE' || st === 'PROCESSING_DONE') return;
      if (st === 'PROCESSING_FAILED') throw new Error('video processing failed on LinkedIn');
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error('video processing timed out');
}

async function uploadAll(mediaPaths, ownerUrn, token) {
  if (!mediaPaths || mediaPaths.length === 0) return { mediaType: 'text', urns: [] };
  const kinds = [...new Set(mediaPaths.map(classify))];
  if (kinds.includes('unknown')) throw new Error(`unsupported media file type among: ${mediaPaths.join(', ')}`);
  if (kinds.length > 1) throw new Error(`a post must use a single media type; got ${kinds.join(' + ')}`);
  const kind = kinds[0];
  if (kind === 'image') {
    const urns = [];
    for (const p of mediaPaths) urns.push(await uploadImage(p, ownerUrn, token));
    return { mediaType: urns.length > 1 ? 'multi-image' : 'image', urns };
  }
  if (kind === 'document') {
    if (mediaPaths.length > 1) throw new Error('only one PDF document per post is supported');
    return { mediaType: 'document', urns: [await uploadDocument(mediaPaths[0], ownerUrn, token)] };
  }
  if (kind === 'video') {
    if (mediaPaths.length > 1) throw new Error('only one video per post is supported');
    return { mediaType: 'video', urns: [await uploadVideo(mediaPaths[0], ownerUrn, token)] };
  }
  throw new Error(`unhandled media kind: ${kind}`);
}

module.exports = { classify, uploadImage, uploadDocument, uploadVideo, uploadAll, MEDIA_DIR };
