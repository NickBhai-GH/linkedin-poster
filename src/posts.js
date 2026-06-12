'use strict';

// Publishes an organic post to a member's feed via the Posts API (/rest/posts).
// Tenant-scoped: caller supplies the access `token` and the author URN.
const media = require('./media');

const REST = 'https://api.linkedin.com/rest';

function apiVersion() { return process.env.LINKEDIN_VERSION || '202605'; }

// LinkedIn little-text format: reserved chars in commentary must be backslash-escaped.
function escapeCommentary(text) {
  if (!text) return '';
  return text.replace(/[\\<>#~_|{}@\[\]()*]/g, (c) => `\\${c}`);
}

function buildContent(mediaType, urns, caption) {
  switch (mediaType) {
    case 'text': return undefined;
    case 'image': return { media: { id: urns[0], altText: '' } };
    case 'multi-image': return { multiImage: { images: urns.map((id) => ({ id, altText: '' })) } };
    case 'video': return { media: { id: urns[0], title: (caption || 'Video').slice(0, 400) } };
    case 'document': return { media: { id: urns[0], title: (caption || 'Document').slice(0, 400) } };
    default: throw new Error(`unknown media type: ${mediaType}`);
  }
}

async function publishPost({ token, author, caption, mediaType, urns }) {
  const body = {
    author,
    commentary: escapeCommentary(caption || ''),
    visibility: 'PUBLIC',
    distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] },
    lifecycleState: 'PUBLISHED',
    isReshareDisabledByAuthor: false,
  };
  const content = buildContent(mediaType, urns, caption);
  if (content) body.content = content;

  const res = await fetch(`${REST}/posts`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'LinkedIn-Version': apiVersion(),
      'X-Restli-Protocol-Version': '2.0.0',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`createPost failed (${res.status}): ${await res.text()}`);
  return res.headers.get('x-restli-id') || res.headers.get('x-linkedin-id') || null;
}

// Upload media then publish. Caller supplies token + author (from the tenant).
async function uploadAndPublish({ token, author, caption, mediaPaths }) {
  const { mediaType, urns } = await media.uploadAll(mediaPaths, author, token);
  const urn = await publishPost({ token, author, caption, mediaType, urns });
  return { urn, mediaType };
}

module.exports = { publishPost, uploadAndPublish, escapeCommentary, buildContent };
