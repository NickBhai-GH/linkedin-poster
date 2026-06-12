#!/usr/bin/env node
'use strict';

// Invite-only tenant provisioning.
//   node scripts/add-tenant.js "Customer Name" [slug] [email]
// Prints the personal dashboard URL + a temporary password to hand over.
require('dotenv').config();
const crypto = require('crypto');
const tenants = require('../src/tenants');

const name = process.argv[2];
const slug = process.argv[3] || undefined;
const email = process.argv[4] || undefined;

if (!name) {
  console.error('Usage: node scripts/add-tenant.js "Customer Name" [slug] [email]');
  process.exit(1);
}

const tempPassword = crypto.randomBytes(6).toString('base64').replace(/[^a-zA-Z0-9]/g, '').slice(0, 10);
const t = tenants.create({ name, slug, email, password: tempPassword });
const baseUrl = (process.env.PUBLIC_URL || 'http://localhost:3000').replace(/\/$/, '');

console.log('\n✅ Tenant created\n');
console.log(`  Name:      ${t.name}`);
console.log(`  Dashboard: ${baseUrl}/${t.slug}`);
console.log(`  Password:  ${tempPassword}   (they should change it under Account)`);
console.log('\n  Hand those two lines to the customer. They log in, then click Connect LinkedIn.\n');
