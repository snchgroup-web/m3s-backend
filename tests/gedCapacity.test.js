const test = require('node:test');
const a = require('node:assert/strict');
const fs = require('node:fs');
const { once } = require('node:events');
const express = require('express');
const { PGlite } = require('@electric-sql/pglite');
const { createRegister } = require('../gedPrivateRegister');
const { createGedRouter } = require('../gedPrivate');
const { mergeManifest } = require('../scripts/ged-merge-manifest');
const { digest, readPolicy, scopeFor, approvedDocument, SCAN_MAX_BYTES, MAX_BYTES } = require('../gedPrivatePolicy');

const owner = { userId: 'unit-owner', organizationId: 'unit-org' };
const env = { M3S_IDENTITY_MODE: 'google', M3S_GED_PRIVATE_ENABLED: 'true', API_REQUIRE_AUTH: 'true',
  M3S_GED_OWNER_JSON: JSON.stringify(owner),
  M3S_IDENTITY_BINDING_JSON: JSON.stringify({ ...owner, active: true }) };
const policyFor = (items, profile = 'scans-v3') => readPolicy({ ...env, M3S_GED_IMPORT_PROFILE: profile,
  M3S_GED_IMPORT_MANIFEST_JSON: JSON.stringify(items) });
const user = { id: owner.userId, tenantId: owner.organizationId, authProvider: 'google' };
const bytes = i => Buffer.from('%PDF-1.4\nsample ' + i + '\n%%EOF');
const entries = Array.from({ length: 101 }, (_, i) => ({ category: 'finance', name: 'Sample-' + i + '.pdf',
  sha256: digest(bytes(i)), size: bytes(i).length }));

test('profile requires explicit selection, keeps all old identities, and enforces both byte limits', () => {
  const first = entries.slice(0, 64);
  const all = mergeManifest(first, entries.slice(63, 100), 'scans-v3');
  a.deepEqual(all, entries.slice(0, 100));
  a.deepEqual(mergeManifest(all, first, 'scans-v3'), all);
  a.throws(() => mergeManifest(first, [entries[64]]));
  a.throws(() => mergeManifest(all, [entries[100]], 'scans-v3'));
  a.throws(() => policyFor(entries));
  a.throws(() => policyFor([...first, entries[0]]));
  a.throws(() => policyFor(first, 'pilot-v1'));
  a.throws(() => policyFor(first, 'scans-v4'));
  a.throws(() => policyFor([{ ...first[0], size: SCAN_MAX_BYTES + 1 }]));
  const full = entries.slice(0, 13).map((r, i) => ({ ...r, size: i === 12 ? 4 * MAX_BYTES : SCAN_MAX_BYTES }));
  a.equal(policyFor(full).documents.length, 13);
  a.throws(() => policyFor([...full, entries[13]]));
  const p = policyFor(all);
  a.throws(() => scopeFor(p, { ...user, id: 'other' }));
  a.throws(() => scopeFor(p, { ...user, tenantId: 'other' }));
  a.throws(() => approvedDocument(p, entries[100].sha256));
  a.throws(() => approvedDocument(p, all[99].sha256, bytes(98)));
  for (const [i, item] of all.entries()) a.equal(approvedDocument(p, item.sha256, bytes(i)).name, item.name);
});

test('100 stored receipts remain listed, visible through the route, and uniquely linked after reopening', async t => {
  const policy = policyFor(entries.slice(0, 100));
  const scope = scopeFor(policy, user);
  const db = new PGlite();
  t.after(() => db.close());
  const migration = name => db.exec(fs.readFileSync(require.resolve('../sql/' + name + '.sql'), 'utf8'));
  await migration('ged-private-v1');
  await db.exec('CREATE ROLE m3s_ged_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS; GRANT USAGE ON SCHEMA ged_private TO m3s_ged_app; GRANT SELECT, INSERT ON ged_private.documents TO m3s_ged_app; GRANT INSERT ON ged_private.events TO m3s_ged_app;');
  await migration('ged-lifecycle-v2');
  await migration('ged-expense-links-candidate');
  await migration('ged-scans-v3');
  await db.exec('GRANT SELECT, INSERT ON ged_private.expense_document_links TO m3s_ged_app; SET ROLE m3s_ged_app;');
  const make = () => createRegister({ connect: async () => ({ query: db.query.bind(db), release() {} }) },
    { lifecyclePolicy: policy, maxBytes: policy.maxBytes });
  let reg = make();
  for (const item of policy.documents) a.equal((await reg.create(scope, item, '1')).created, true);
  const sale = { id: 'SYN-100', source: 'test.expenses' };
  const id = entries[99].sha256;
  const link = { documentId: id, versionId: id, documentRole: 'transfer_receipt' };
  a.equal((await reg.attachExpenseDocument(scope, sale, link)).created, true);
  reg = make();
  a.equal((await reg.list(scope)).length, 100);
  a.equal((await reg.lifecycle.list(scope)).length, 100);
  a.equal((await reg.create(scope, entries[99], '1')).created, false);
  a.equal((await reg.attachExpenseDocument(scope, sale, link)).created, false);
  a.equal((await reg.expenseLinks(scope, sale.source, sale.id)).length, 1);
  const app = express();
  app.use(createGedRouter({ policy, getServices: async () => ({ register: reg }),
    authenticate: (req, res, next) => { req.user = user; next(); } }));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const response = await fetch('http://127.0.0.1:' + server.address().port + '/documents');
  a.equal(response.status, 200);
  const data = await response.json();
  a.equal(data.approvalLimit, 100);
  a.equal(data.documents.length, 100);
  a.equal(data.approved.length, 100);
  a.deepEqual(data.documents.map(r => r.id).sort(), policy.documents.map(r => r.sha256).sort());
});
