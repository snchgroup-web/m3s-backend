'use strict';
const { once } = require('node:events');
const assert = require('node:assert/strict');
const test = require('node:test');
const express = require('express');
const { PGlite } = require('@electric-sql/pglite');
const { readFileSync } = require('node:fs');
const { createGedRouter } = require('../gedPrivate');
const { digest } = require('../gedPrivatePolicy');
const { createRegister } = require('../gedPrivateRegister');
const { createFinanceAuthorizationMiddleware } = require('../financeAccess');
const { incomeReader, inspectRegisters } = require('../financePaymentSources');

const source = 'fixture-local.sandbox.income';
const id = 'R-100';
const receipt = { id, amount_contract_version: 2, source_amounts: {
  original_currency: 'XOF', total_received: 900, equivalent_cfa: 900,
  equivalent_chf: null, conversion_source: null
} };

test('income reader uses one resolved source and a dry run, never guesses amounts', async () => {
  let rows = [receipt], plan;
  const config = { source, amountsReady: true, location: 'US', bigquery: {
    async createQueryJob(q) { assert.equal(q.dryRun, true); assert.equal(q.params.id, ''); plan = q.query; },
    async query(q) {
      assert.equal(q.query, plan);
      assert.equal(q.params.id, id);
      assert.match(q.query, /match_count=1 AND amount_contract_version=2/);
      assert.match(q.query, /AIDE SOCIALE/);
      assert.doesNotMatch(q.query, /CLIENT_BENEFICIAIRE|COMMENTAIRE|R-100/);
      return [rows];
    }
  } };
  assert.throws(() => incomeReader({ ...config, amountsReady: false }));
  assert.throws(() => incomeReader({ ...config, source: 'invalid source' }));
  const reader = incomeReader(config);
  await reader.probe();
  await assert.rejects(reader.read('SIM-REC-100'));
  assert.equal((await reader.read(id)).total_received, 900);
  for (rows of [[], [receipt, receipt], [{ ...receipt, amount_contract_version: 1 }],
      [{ ...receipt, id:'R-OTHER' }], [{ ...receipt, source_amounts:null }]]) {
    assert.equal(await reader.read(id), null);
  }
});

test('production payment read respects scope, current GED revisions and the absence of sales registers', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  const schema = file => db.exec(readFileSync(require.resolve('../sql/' + file), 'utf8'));
  await schema('ged-private-v1.sql');
  await db.exec('CREATE ROLE m3s_ged_app NOLOGIN NOINHERIT NOBYPASSRLS; GRANT USAGE ON SCHEMA ged_private TO m3s_ged_app;');
  for (const file of ['ged-lifecycle-v2.sql','ged-expense-links-candidate.sql','ged-income-links-candidate.sql']) await schema(file);
  await db.exec('GRANT SELECT, INSERT ON ALL TABLES IN SCHEMA ged_private TO m3s_ged_app; SET ROLE m3s_ged_app');
  assert.deepEqual(await inspectRegisters(db), { ged: 'readable', sales: 'missing', invoices: 'missing' });
  const owner = { userId: 'holder', organizationId: 'org' };
  const scope = { owner:digest(owner.userId), tenant:digest(owner.organizationId) };
  const documents = ['invoice','receipt','unrelated','replacement'].map(name => ({
    name: name + '.pdf', category:'finance', size: 512, sha256:digest(name)
  }));
  const policy = {owner,documents};
  let readonly = false;
  const pool = { connect: async () => ({ async query(sql, values) {
    if (sql.startsWith('BEGIN')) readonly = sql === 'BEGIN READ ONLY';
    if (sql.includes('WITH latest AS')) assert.equal(readonly, true);
    return db.query(sql,values);
  }, release() {} }) };
  const register = createRegister(pool, { lifecyclePolicy:policy, incomeLinksEnabled:true });
  for (const entry of documents) await register.create(scope, entry, '1234567890');
  const [invoice,proof,other,replacement] = documents.map(x=>x.sha256);
  const attach = (key,hash,role,ref) => register.attachIncomeDocument(scope,{source,id:key},
    { documentId:hash,versionId:hash,documentRole:role,externalReference:ref });
  await attach(id,invoice,'invoice','I1');
  await attach(id,proof,'payment_receipt','P0');
  await attach(id,proof,'payment_receipt','P1');
  assert.deepEqual(await register.incomeCandidates(scope,source,['P0'],[digest('old')]),[]);
  assert.deepEqual(await register.incomeCandidates({...scope,owner:digest('other')},source,['P1'],[proof]),[]);
  assert.deepEqual(await register.incomeCandidates(scope,source+'2',['P1'],[proof]),[]);
  let calls=0, user;
  const principal = { id:owner.userId,tenantId:owner.organizationId,authProvider:'google',
    financePermissionsExplicit:true,permissions:['finance:read'] };
  const app = express();
  const config = {
    policy,authenticate(req,res,next){ if(!user) return res.sendStatus(401);req.user=user;next(); },
    financeRead:createFinanceAuthorizationMiddleware('finance:read'),
    resolveIncome:async key=>{ calls++; return key===id ? {source,id} : null; },
    reviewIncomeSource:()=>incomeReader({source,location:'US',amountsReady:true,bigquery:{query:async()=>[[receipt]]}}),
    getServices:async()=>({register}),resolveExpense:async()=>null,listReviewExpenses:async()=>[]
  };
  app.use('/on',createGedRouter({...config,paymentReviewEnabled:true}));
  app.use('/off',createGedRouter({...config,paymentReviewEnabled:false}));
  const server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{ server.closeAllConnections(); server.close(); });
  const request=async(status,path='/on/payment-reviews/income/'+id,method='GET')=>{
    const res=await fetch('http://127.0.0.1:'+server.address().port+path,
      {method,headers:{Origin:'https://seneswiss-group.com'}});
    assert.equal(res.status,status);
    assert.match(res.headers.get('cache-control'),/no-store/);
    if(status===200)return res.json();
  };
  await request(401);
  for (const patch of [{id:'other'},{tenantId:'other'},{authProvider:'legacy'},{permissions:[]}]) {
    user={...principal,...patch};await request(403);
  }
  user=principal;
  await request(404,'/off/payment-reviews/income/'+id);
  await request(400,'/on/payment-reviews/income/'+id+'?saleId=anything');
  for (const method of ['POST','PUT','DELETE','PATCH']) await request(404,undefined,method);
  assert.equal(calls,0);
  const index=await request(200,'/on/payment-reviews');
  assert.deepEqual(index.saleReview,{ readOnly:true,canConfirm:false,status:'NO_SALE_SELECTED' });
  assert.equal(calls,0);
  const before=await register.incomeLinks(scope,source,id);
  assert.deepEqual(await request(200),{success:true,review:{readOnly:true,canConfirm:false,status:'LINKS_PRESENT'}});
  assert.deepEqual(await register.incomeLinks(scope,source,id),before);
  await register.lifecycle.mutate(scope,proof,{action:'version',expectedRevision:0,versionId:replacement});
  assert.equal((await request(200)).review.status,'CHECK_DOCUMENTS');
  await register.attachIncomeDocument(scope,{source,id},{documentId:proof,versionId:replacement,
    documentRole:'payment_receipt',externalReference:'P1'});
  assert.equal((await request(200)).review.status,'LINKS_PRESENT');
  await attach('R-200',other,'payment_receipt','P1');
  assert.equal((await request(200)).review.status,'CHECK_DOCUMENTS');
});
