'use strict';
const { once } = require('node:events');
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { createGedRouter } = require('../gedPrivate');
const { createFinanceAuthorizationMiddleware } = require('../financeAccess');

test('payment index requires the enabled feature, Google owner, tenant and finance read on every request', async t => {
  let user, calls = 0;
  const owner = { userId: 'holder', organizationId: 'pilot' };
  const principal = { id: owner.userId, tenantId: owner.organizationId, authProvider: 'google',
    financePermissionsExplicit: true, permissions: ['finance:read'] };
  let rows = [{ id: 'SIM', description: 'Test', other: 'not returned' }];
  const app = express();
  for (const enabled of [true, false]) {
    app.use('/' + String(enabled), createGedRouter({
      policy: { owner }, paymentReviewEnabled: enabled,
      authenticate(req, res, next) {
        if (!user) return res.sendStatus(401);
        req.user = user;
        return next();
      },
      financeRead: createFinanceAuthorizationMiddleware('finance:read'),
      getServices: async () => ({ register: { lifecycle: {}, expenseLinks: async () => [] } }),
      resolveExpense: async () => { throw Error('Unexpected details request'); },
      listReviewExpenses: async () => { calls++; return rows; }
    }));
  }
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  async function check(code, path = 'true', method = 'GET') {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/' + path + '/payment-reviews', { method, headers: { Origin: 'https://seneswiss-group.com' } });
    assert.equal(response.status, code);
    assert.match(response.headers.get('cache-control'), /no-store/);
    return response;
  }
  await check(401);
  for (const change of [{ id: 'other' }, { tenantId: 'other' }, { permissions: [] }, { authProvider: 'legacy' }]) {
    user = { ...principal, ...change };
    await check(403);
  }
  user = principal;
  await check(404, 'false');
  await check(404, 'true', 'POST');
  assert.equal(calls, 0);
  assert.deepEqual(await (await check(200)).json(), {
    success: true, readOnly: true, expenses: [{ id: 'SIM', description: 'Test' }]
  });
  rows = rows.concat(rows);
  await check(503);
  assert.equal(calls, 2);
});
