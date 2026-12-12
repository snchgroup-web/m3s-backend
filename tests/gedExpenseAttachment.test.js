const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { readFileSync } = require('node:fs');
const express = require('express');
const { PGlite } = require('@electric-sql/pglite');
const { createGedRouter } = require('../gedPrivate');
const { createRegister, validateExpenseDocumentLink } = require('../gedPrivateRegister');
const { digest } = require('../gedPrivatePolicy');

const pdfEntry = (name, category) => {
  const bytes = Buffer.from(`%PDF-1.4\nSYNTHETIC ${name}\n%%EOF`);
  return { name: `${name}.pdf`, sha256: digest(bytes), size: bytes.length, category };
};

async function registerFixture(t, incomeLinksEnabled = false) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(readFileSync(require.resolve('../sql/ged-private-v1.sql'), 'utf8'));
  await db.exec(`CREATE ROLE m3s_ged_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
    GRANT USAGE ON SCHEMA ged_private TO m3s_ged_app;
    GRANT SELECT, INSERT ON ged_private.documents TO m3s_ged_app;
    GRANT INSERT ON ged_private.events TO m3s_ged_app;`);
  await db.exec(readFileSync(require.resolve('../sql/ged-lifecycle-v2.sql'), 'utf8'));
  await db.exec(readFileSync(require.resolve('../sql/ged-expense-links-candidate.sql'), 'utf8'));
  if (incomeLinksEnabled) {
    await db.exec(readFileSync(require.resolve('../sql/ged-income-links-candidate.sql'), 'utf8'));
    await db.exec('GRANT SELECT, INSERT ON ged_private.income_document_links TO m3s_ged_app;');
  }
  await db.exec('GRANT SELECT, INSERT ON ged_private.expense_document_links TO m3s_ged_app; SET ROLE m3s_ged_app;');
  const entries = [pdfEntry('Invoice root', 'finance'), pdfEntry('Invoice version', 'finance'),
    pdfEntry('Private note', 'personal'), pdfEntry('Correspondence note', 'correspondence')];
  const policy = { owner: { userId: 'synthetic-user', organizationId: 'synthetic-org' }, documents: entries };
  const scope = { tenant: digest(policy.owner.organizationId), owner: digest(policy.owner.userId) };
  const pool = { connect: async () => ({ query: (sql, params) => db.query(sql, params), release() {} }) };
  const register = createRegister(pool, { lifecyclePolicy: policy, incomeLinksEnabled });
  for (const entry of entries) await register.create(scope, entry, '1234567890');
  return { db, entries, policy, scope, register,
    expense: { id: 'DEP-SYNTHETIC', source: 'synthetic.expenses' } };
}

test('CB-2 rechecks the live identity and finance grant before serving an already viewed receipt', async t => {
  // Only the provider is simulated. Use the M3S identity binding, account resolver,
  // Finance middleware, GED scope and SQL register together on the same session.
  const { createIdentityRuntime } = require('../identityRuntime');
  const { createFinanceAuthorizationMiddleware } = require('../financeAccess');
  const f = await registerFixture(t);
  const account = { id: f.policy.owner.userId, tenantId: f.policy.owner.organizationId,
    role: 'Manager', active: true, financePermissions: ['finance:read'] };
  const binding = { subject: 'fixture-subject', tenantId: null, projectId: 'demo-cb2',
    userId: account.id, organizationId: account.tenantId, active: true,
    permissions: ['finance:read'], role: account.role };
  const now = Math.floor(Date.now() / 1000);
  const claims = { sub: binding.subject, uid: binding.subject, email_verified: true,
    iss: 'https://securetoken.google.com/demo-cb2', aud: binding.projectId,
    firebase: { sign_in_second_factor: 'totp' }, iat: now, auth_time: now, exp: now + 3600 };
  let revoked = false, calls = 0, reads = 0, resolutions = 0;
  const runtime = createIdentityRuntime({
    env: { M3S_IDENTITY_MODE: 'google', API_REQUIRE_AUTH: 'true',
      M3S_IDENTITY_BINDING_JSON: JSON.stringify(binding),
      M3S_FIREBASE_WEB_CONFIG_JSON: JSON.stringify({ projectId: binding.projectId,
        authDomain: 'demo-cb2.firebaseapp.com', apiKey: 'AIza' + 'x'.repeat(35), appId: 'test' }) },
    getAccounts: () => [account], credentials: { client_email: 'fixture', private_key: 'fixture' },
    authenticateLegacy: () => assert.fail('Unexpected legacy fallback'),
    createAuth: () => ({ verifyIdToken: async (token, checkRevoked) => {
      if (!checkRevoked || token !== 'test-session') throw Error('unexpected verification');
      calls++;
      if (revoked) throw Error('test session revoked');
      return claims;
    } })
  });
  const id = f.entries[0].sha256;
  await f.register.attachExpenseDocument(f.scope, f.expense,
    { documentId: id, versionId: id, documentRole: 'payment_receipt', externalReference: 'REF-TEST' });
  const bytes = Buffer.from('%PDF-1.4\nSYNTHETIC Invoice root\n%%EOF');
  assert.equal(digest(bytes), id);
  const app = express();
  app.use('/api/ged/private', createGedRouter({
    policy: f.policy, authenticate: runtime.authenticate, paymentReviewEnabled: true,
    financeRead: createFinanceAuthorizationMiddleware('finance:read'),
    resolveExpense: async key => {
      resolutions++;
      return key === f.expense.id ? { ...f.expense, amount_contract_version: 2,
        source_amounts: { original_currency: 'XOF', total_paid: 5000, principal: 4950, fees: 50,
          recipient_currency: 'XOF', recipient_amount: 4950 } } : null;
    },
    getServices: async () => ({ register: f.register,
      storage: { async get(reference) { reads++; assert.equal(reference.sha256, id); return bytes; } } })
  }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = 'http://127.0.0.1:' + server.address().port + '/api/ged/private/expenses/' + f.expense.id + '/documents';
  const list = '?review=1', file = '/' + id + '/content';
  async function request(suffix, expected) {
    const response = await fetch(url + suffix, { headers: { Authorization: 'Bearer test-session' } });
    assert.equal(response.status, expected);
    assert.match(response.headers.get('cache-control'), /no-store/);
    const body = Buffer.from(await response.arrayBuffer());
    if (expected !== 200) {
      assert.ok(!body.includes('REF-TEST') && !body.includes(id) && !body.includes('%PDF-'));
    } else if (suffix === file) assert.equal(digest(body), id);
    else assert.equal(JSON.parse(body).review.amounts.total, 5000);
  }
  await request(list, 200);
  await request(file, 200);
  account.financePermissions = [];
  await request(file, 403);
  await request(list, 403);
  account.financePermissions = ['finance:read'];
  account.active = false;
  await request(file, 401);
  account.active = true;
  claims.firebase = {};
  await request(list, 401);
  claims.firebase = { sign_in_second_factor: 'totp' };
  revoked = true;
  await request(file, 401);
  await request(list, 401);
  assert.equal(calls, 8);
  assert.equal(resolutions, 2);
  assert.equal(reads, 1);
  assert.equal((await f.register.expenseLinks(f.scope, f.expense.source, f.expense.id)).length, 1);
});

test('expense attachment input is small, strict and normalized', () => {
  const id = 'a'.repeat(64);
  assert.deepEqual(validateExpenseDocumentLink({ documentId: id, versionId: id, documentRole: 'invoice' }),
    { documentId: id, versionId: id, documentRole: 'invoice', externalReference: null });
  for (const value of [null, [], {},
    { documentId: id, versionId: id, documentRole: 'unknown' },
    { documentId: id, versionId: id, documentRole: 'invoice', extra: true },
    { documentId: id, versionId: id, documentRole: 'invoice', externalReference: ' padded ' },
    { documentId: id, versionId: id, documentRole: 'invoice', externalReference: '<unsafe>' }]) {
    assert.throws(() => validateExpenseDocumentLink(value), /GED_INVALID_COMMAND/);
  }
});

test('server wires GED finance authorization independently of the legacy API auth flag', () => {
  const source = readFileSync(require.resolve('../server.js'), 'utf8');
  const start = source.indexOf('app.use(GED_PREFIX, createGedRuntime');
  const end = source.indexOf("app.get('/api/auth/provider'", start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const wiring = source.slice(start, end);
  assert.match(wiring, /financeRead:\s*createFinanceAuthorizationMiddleware\(FINANCE_PERMISSIONS\.READ\)/);
  assert.match(wiring, /financeWrite:\s*createFinanceAuthorizationMiddleware\(FINANCE_PERMISSIONS\.WRITE\)/);
  assert.match(wiring, /canAttachExpense:\s*req\s*=>/);
  assert.doesNotMatch(wiring, /finance(?:Read|Write):\s*requireFinance/);
});

test('append-only attachment enforces finance/current lifecycle and owner isolation', async t => {
  const f = await registerFixture(t, true);
  const [root, version, personal, correspondence] = f.entries;
  const base = { documentId: root.sha256, versionId: root.sha256, documentRole: 'invoice' };
  assert.throws(() => f.register.attachExpenseDocument(f.scope, f.expense,
    { ...base, documentId: 'f'.repeat(64), versionId: 'f'.repeat(64) }), /GED_DOCUMENT_NOT_APPROVED/);
  assert.throws(() => f.register.attachExpenseDocument(f.scope, f.expense,
    { ...base, documentId: personal.sha256, versionId: personal.sha256 }), /GED_VERSION_NOT_APPROVED/);
  for (const kind of ['attachExpenseDocument', 'attachIncomeDocument']) assert.throws(() => f.register[kind](f.scope, f.expense,
    { ...base, documentId: correspondence.sha256, versionId: correspondence.sha256 }), /GED_VERSION_NOT_APPROVED/);
  await assert.rejects(f.register.attachExpenseDocument({ ...f.scope, owner: digest('other') }, f.expense, base),
    /GED_NOT_FOUND/);
  await f.register.lifecycle.mutate(f.scope, root.sha256,
    { action: 'version', expectedRevision: 0, versionId: version.sha256 });
  await assert.rejects(f.register.attachExpenseDocument(f.scope, f.expense, base), /GED_VERSION_CONFLICT/);
  const current = { ...base, versionId: version.sha256, externalReference: 'INV-2026-001' };
  const first = await f.register.attachExpenseDocument(f.scope, f.expense, current);
  assert.equal(first.created, true);
  // PGlite serializes one embedded connection: this is an idempotent collision
  // smoke test, not proof of PostgreSQL multi-session lock scheduling.
  const retries = await Promise.all(Array.from({ length: 8 }, () =>
    f.register.attachExpenseDocument(f.scope, f.expense, current)));
  assert.equal(retries.every(result => result.created === false), true);
  await f.db.query("SELECT set_config('m3s.tenant',$1,false),set_config('m3s.owner',$2,false)",
    [f.scope.tenant, f.scope.owner]);
  assert.equal((await f.db.query('SELECT * FROM ged_private.expense_document_links')).rows.length, 1);
  await f.register.lifecycle.mutate(f.scope, root.sha256, { action: 'trash', expectedRevision: 1 });
  await assert.rejects(f.register.attachExpenseDocument(f.scope, f.expense, current), /GED_DOCUMENT_TRASHED/);
});

for (const kind of ['expense', 'income']) test(`${kind} HTTP attachment requires read, write, same origin and exposes lifecycle capability`, async t => {
  const f = await registerFixture(t, kind === 'income');
  const root = f.entries[0];
  let denyRead = false;
  let denyWrite = false;
  let missingExpense = false;
  const app = express();
  app.use('/api/ged/private', createGedRouter({ policy: f.policy,
    authenticate(req, _res, next) {
      req.user = { id: f.policy.owner.userId, tenantId: f.policy.owner.organizationId, authProvider: 'google' };
      next();
    },
    financeRead: (_req, res, next) => denyRead ? res.sendStatus(403) : next(),
    financeWrite: (_req, res, next) => denyWrite ? res.sendStatus(403) : next(),
    canAttachExpense: () => !denyRead && !denyWrite,
    [kind === 'income' ? 'resolveIncome' : 'resolveExpense']: async id => !missingExpense && id === f.expense.id ? f.expense : null,
    getServices: async () => ({ register: f.register, storage: {} })
  }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const origin = 'https://seneswiss-group.com';
  const documentsUrl = `http://127.0.0.1:${server.address().port}/api/ged/private/documents`;
  const url = `http://127.0.0.1:${server.address().port}/api/ged/private/${kind === 'income' ? 'income' : 'expenses'}/${f.expense.id}/documents`;
  const body = JSON.stringify({ documentId: root.sha256, versionId: root.sha256, documentRole: 'invoice' });
  const send = (headers = { origin, 'content-type': 'application/json' }, requestBody = body) =>
    fetch(url, { method: 'POST', headers, body: requestBody });
  const listed = await (await fetch(documentsUrl)).json();
  assert.deepEqual(listed.capabilities, { expenseAttach: kind === 'expense', incomeAttach: kind === 'income' });
  denyRead = true;
  assert.deepEqual((await (await fetch(documentsUrl)).json()).capabilities, { expenseAttach: false, incomeAttach: false });
  assert.equal((await send()).status, 403); denyRead = false;
  denyWrite = true;
  assert.deepEqual((await (await fetch(documentsUrl)).json()).capabilities, { expenseAttach: false, incomeAttach: false });
  assert.equal((await send()).status, 403); denyWrite = false;
  assert.equal((await send({ 'content-type': 'application/json' })).status, 403);
  assert.equal((await send({ origin: 'https://foreign.example', 'content-type': 'application/json' })).status, 403);
  assert.equal((await send(undefined, JSON.stringify({ ...JSON.parse(body), unexpected: true }))).status, 400);
  assert.equal((await send(undefined, '{')).status, 400);
  assert.equal((await send(undefined, JSON.stringify({ externalReference: 'x'.repeat(3000) }))).status, 413);
  missingExpense = true; assert.equal((await send()).status, 404); missingExpense = false;
  let response = await send(); assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), { success: true, created: true, link: {
    [kind === 'income' ? 'incomeId' : 'expenseId']: f.expense.id, documentId: root.sha256, versionId: root.sha256,
    documentRole: 'invoice', externalReference: null, revision: 1 } });
  response = await send(); assert.equal(response.status, 200); assert.equal((await response.json()).created, false);
  if (kind === 'income') {
    assert.equal((await f.register.incomeLinks(f.scope, f.expense.source, f.expense.id)).length, 1);
    assert.equal((await f.register.expenseLinks(f.scope, f.expense.source, f.expense.id)).length, 0);
    assert.equal((await f.register.incomeLinks({ ...f.scope, owner: digest('other') }, f.expense.source, f.expense.id)).length, 0);
    await assert.rejects(f.db.query('DELETE FROM ged_private.income_document_links'), /permission denied/i);
    await assert.rejects(f.db.query("UPDATE ged_private.income_document_links SET external_reference='tampered'"), /permission denied/i);
  }
});

test('CB-2 reads one existing expense under GED policy, including after database recovery', async t => {
  const f = await registerFixture(t);
  const { paymentEvidence } = require('../financePaymentEvidence');
  const { createFinanceAuthorizationMiddleware } = require('../financeAccess');
  const principal = { authProvider: 'google', id: f.policy.owner.userId, tenantId: f.policy.owner.organizationId,
    permissions: ['finance:read'], financePermissionsExplicit: true };
  const expense = { ...f.expense, amount_contract_version: 2, source_amounts: {
    original_currency: 'XOF', total_paid: 5000, principal: 4950, fees: 50,
    recipient_currency: 'XOF', recipient_amount: 4950
  } };
  const doc = { id: f.entries[0].sha256, category: 'finance', documentRole: 'payment_receipt', externalReference: 'REF-TEST' };
  assert.equal(paymentEvidence(expense, [doc, doc]).receipts, 1);
  assert.equal(paymentEvidence(expense, [doc, { ...doc, id: f.entries[1].sha256 }]).status, 'REFERENCE_CONFLICT');
  assert.equal(paymentEvidence(expense, [{ ...doc, documentRole: 'invoice' }]).status, 'NO_RECEIPT');
  assert.equal(paymentEvidence({ ...expense, source_amounts: { ...expense.source_amounts, fees: 25 } }, [doc]).status, 'CHECK_AMOUNT');
  assert.equal(paymentEvidence(f.expense, [doc]).amounts, null);
  const link = { documentId: doc.id, versionId: doc.id, documentRole: doc.documentRole, externalReference: doc.externalReference };
  await f.register.attachExpenseDocument(f.scope, f.expense, link);
  let register = f.register, user = principal, resolutions = 0;
  const app = express();
  app.use('/api/ged/private', createGedRouter({
    policy: f.policy, paymentReviewEnabled: true, getServices: async () => ({ register }),
    authenticate(req, res, next) { if (!user) return res.sendStatus(401); req.user = user; next(); },
    financeRead: createFinanceAuthorizationMiddleware('finance:read'),
    resolveExpense: async (id, opts) => { resolutions++; return id === expense.id ? (opts?.review ? expense : f.expense) : null; }
  }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = 'http://127.0.0.1:' + server.address().port + '/api/ged/private/expenses/' + expense.id + '/documents';
  const read = async (status, path = url + '?review=1', options) => {
    const res = await fetch(path, options);
    assert.equal(res.status, status);
    assert.match(res.headers.get('cache-control'), /no-store/);
    if (status === 200) return res.json();
  };
  user = null; await read(401);
  user = { ...principal, tenantId: 'other' }; await read(403);
  user = { ...principal, id: 'other' }; await read(403);
  user = { ...principal, permissions: [] }; await read(403);
  user = principal; await read(403, undefined, { headers: { origin: 'https://invalid.example' } });
  assert.equal(resolutions, 0);
  assert.equal((await read(200, url)).review, undefined);
  const before = await read(200);
  assert.equal(before.documents.length, 1);
  assert.deepEqual(before.review, { expenseId: expense.id, status: 'TO_REVIEW', receipts: 1, readOnly: true,
    amounts: { currency: 'XOF', total: 5000, principal: 4950, fees: 50, recipientCurrency: 'XOF', recipient: 4950 } });
  assert.equal(JSON.stringify(before.review).includes('REF-TEST'), false);
  await f.db.exec('RESET ROLE');
  const archive = await f.db.dumpDataDir('gzip');
  const restored = new PGlite('memory://', { loadDataDir: archive });
  t.after(() => restored.close());
  await restored.exec('SET ROLE m3s_ged_app');
  register = createRegister({ connect: async () => ({ query: restored.query.bind(restored), release() {} }) },
    { lifecyclePolicy: f.policy });
  const after = await read(200);
  assert.deepEqual(after, before);
  assert.equal((await register.expenseLinks(f.scope, expense.source, expense.id)).length, 1);
  user = { ...principal, permissions: [] }; await read(403);
  t.diagnostic(JSON.stringify({ synthetic: true, bytes: archive.size, archive: digest(Buffer.from(await archive.arrayBuffer())),
    before: digest(JSON.stringify(before)), after: digest(JSON.stringify(after)), links: 1 }));
});
