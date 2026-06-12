#!/usr/bin/env node
'use strict';

// Admin recovery: reset a locked-out tenant's password.
//   node scripts/reset-password.js <slug> [newPassword]
// With no password given, generates a temporary one and prints it.
require('dotenv').config();
const crypto = require('crypto');
const db = require('../src/db');
const tenants = require('../src/tenants');

const slug = process.argv[2];
const provided = process.argv[3];
if (!slug) {
  console.error('Usage: node scripts/reset-password.js <slug> [newPassword]');
  process.exit(1);
}
const t = db.getTenantBySlug(slug);
if (!t) { console.error(`No tenant with slug "${slug}". Known: ${db.listTenants().map((x) => x.slug).join(', ')}`); process.exit(1); }

const pw = provided || crypto.randomBytes(6).toString('base64').replace(/[^a-zA-Z0-9]/g, '').slice(0, 10);
tenants.setPassword(t.id, pw);
console.log(`\n✅ Password for "${t.slug}" (${t.name || ''}) reset.`);
console.log(`   New password: ${pw}\n   They can change it under Account.\n`);
