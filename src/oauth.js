'use strict';

// Stateless LinkedIn OAuth helpers for the multi-tenant app.
// One developer app + one global redirect URI serves every tenant; the tenant is
// carried in the session alongside the `state` param. Token storage lives in tenants.js.
const AUTH_URL = 'https://www.linkedin.com/oauth/v2/authorization';
const TOKEN_URL = 'https://www.linkedin.com/oauth/v2/accessToken';
const USERINFO_URL = 'https://api.linkedin.com/v2/userinfo';
const SCOPES = ['openid', 'profile', 'w_member_social'];

function cfg() {
  return {
    clientId: process.env.LINKEDIN_CLIENT_ID,
    clientSecret: process.env.LINKEDIN_CLIENT_SECRET,
    redirectUri: process.env.REDIRECT_URL, // ONE global callback for all tenants
  };
}

function authorizationUrl(state) {
  const { clientId, redirectUri } = cfg();
  const u = new URL(AUTH_URL);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('client_id', clientId);
  u.searchParams.set('redirect_uri', redirectUri);
  u.searchParams.set('scope', SCOPES.join(' '));
  u.searchParams.set('state', state);
  return u.toString();
}

async function tokenRequest(params) {
  const { clientId, clientSecret } = cfg();
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, ...params }),
  });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = { raw: text }; }
  if (!res.ok) throw new Error(`Token request failed (${res.status}): ${json.error_description || json.error || text}`);
  return json;
}

async function fetchUserInfo(accessToken) {
  const res = await fetch(USERINFO_URL, { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!res.ok) throw new Error(`userinfo failed (${res.status}): ${await res.text()}`);
  return res.json();
}

// Exchange code -> { access_token, expires_in, member_urn, member_name }. Caller persists it.
async function exchangeCode(code) {
  const { redirectUri } = cfg();
  const tok = await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: redirectUri });
  const me = await fetchUserInfo(tok.access_token);
  return {
    access_token: tok.access_token,
    expires_in: tok.expires_in || 0,
    member_urn: `urn:li:person:${me.sub}`,
    member_name: me.name || [me.given_name, me.family_name].filter(Boolean).join(' ') || null,
  };
}

module.exports = { SCOPES, authorizationUrl, exchangeCode };
