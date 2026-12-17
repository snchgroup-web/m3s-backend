'use strict';
const { once } = require('node:events');
const assert = require('node:assert/strict');
const test = require('node:test');
const express = require('express');
const { createGedRouter } = require('../gedPrivate');
const { digest } = require('../gedPrivatePolicy');
const { createFinanceAuthorizationMiddleware } = require('../financeAccess');
const { salesReader } = require('../financeSalesRead');

const owner = {userId:'owner-example',organizationId:'organisation-example'};
const scope = {tenant:digest(owner.organizationId),owner:digest(owner.userId)};
const scopeHash = digest(JSON.stringify([scope.tenant,scope.owner]));
const projectId='mon-projet-data-2sg', datasetId='m3s_2sg';
function fixture() {
  const ctx = { items:[], queries:0, reads:0, plans:0, change:m=>m };
  const bigquery = {
    dataset(ds) {
      assert.equal(ds,datasetId);
      return {table:tableId=>({async getMetadata(){
        ctx.reads++;
        const sale = tableId === 'cb2_registres_v1_vente';
        assert.ok(sale || tableId === 'cb2_registres_v1_facture');
        const names=sale?'scope_hash sale_id customer_id acceptance_ref accepted_at currency price':
          'scope_hash invoice_ref sale_id customer_id issued_at currency total ged_version';
        return [ctx.change({type:'TABLE',location:'US',etag:'version',tableReference:{projectId,datasetId,tableId},
          labels:{usage:'cb2_registres_v1',environment:'production',module:sale?'crm':'finances'},
          schema:{fields:names.split(' ').map(name=>({name,type:'STRING',mode:'REQUIRED'}))}})];
      }})};
    },
    async createQueryJob(q){assert.ok(q.dryRun);ctx.plans++;},
    async query(q){
      ctx.queries++;
      assert.equal(q.params.scope,scopeHash);
      assert.equal(q.query.split('WHERE scope_hash=@scope').length,3);
      assert.ok(q.query.startsWith('SELECT ') && q.query.includes('UNION ALL'));
      assert.doesNotMatch(q.query,/INSERT|DELETE|UPDATE|MERGE|CREATE|DROP|;|_test_/i);
      return [ctx.items];
    }
  };
  ctx.reader=salesReader({bigquery,projectId,datasetId});
  return ctx;
}
const sale={kind:'vente',sale_id:'V-EXAMPLE',scope_hash:scopeHash,customer_id:'C-EXAMPLE',
 reference:'A-EXAMPLE',currency:'XOF',value_text:'700',event_time:'2026-12-14T12:00:00.000Z'};
const invoice={...sale,kind:'facture',reference:'F-EXAMPLE',ged_version:digest('synthetic invoice')};

test('one scoped sales read, accepts pending invoicing and never exposes scope, customer or file hash',async()=>{
  const c=fixture();
  await c.reader.probe();
  assert.deepEqual([c.plans,c.queries],[1,0]);
  assert.deepEqual(await c.reader.read(scope),[]);
  c.items=[sale];
  assert.equal((await c.reader.read(scope))[0].invoice,null);
  c.items=[invoice,sale,{...sale,sale_id:'V-OTHER',reference:'A-OTHER'}];
  const result=await c.reader.read(scope);
  assert.equal(result.length,2);
  assert.deepEqual(result.find(s=>s.id===sale.sale_id),{
    id:sale.sale_id,acceptedAt:sale.event_time,currency:'XOF',price:700,
    invoice:{reference:invoice.reference,issuedAt:invoice.event_time}});
  assert.ok(!JSON.stringify(result).includes('C-EXAMPLE'));
});

test('duplicates, conflicting links, synthetic IDs, missing or invalid amounts and replaced data fail closed',async()=>{
  const c=fixture();
  const other={...sale,sale_id:'V-OTHER',reference:'A-OTHER'};
  for (c.items of [[sale,sale],[invoice],[sale,invoice,invoice],[sale,{...sale,sale_id:'V-OTHER'}],
    [sale,invoice,other,{...invoice,sale_id:'V-OTHER',reference:'F-OTHER'}],
    [sale,invoice,other,{...invoice,sale_id:'V-OTHER',ged_version:digest('other')}],
    [sale,{...invoice,customer_id:'C-OTHER'}],[sale,{...invoice,value_text:'710'}],
    [sale,{...invoice,event_time:'2025-12-14T12:00:00.000Z'}],[{...sale,sale_id:'SIM-SALE-999'}],
    [{...sale,value_text:null}],[{...sale,currency:'CHF'}],[{...sale,value_text:'0'}]]) {
    await assert.rejects(c.reader.read(scope), {code:'CB2_REVIEW_REQUIRED'});
  }
  c.items=[{...sale,scope_hash:digest('different')}];
  await assert.rejects(c.reader.read(scope),{code:'GED_UNAVAILABLE'});
  c.items=[];c.reads=0;
  c.change=m=>({...m,etag:String(c.reads)});
  await assert.rejects(c.reader.read(scope),{code:'GED_UNAVAILABLE'});
  for(const bad of [{type:'VIEW'},{labels:{}},{expirationTime:'100'},{timePartitioning:{}},{schema:{fields:[]}}]){
    c.change=m=>({...m,...bad});
    await assert.rejects(c.reader.probe(),{code:'GED_UNAVAILABLE'});
  }
  assert.throws(()=>salesReader({datasetId:'other',projectId}));
});

test('only authenticated scoped GET can read the payment registers, without affecting expenses',async t=>{
  const c=fixture(),app=express();
  const principal={id:owner.userId,tenantId:owner.organizationId,authProvider:'google',financePermissionsExplicit:true,permissions:['finance:read']};
  let user, shadow=false;
  const config={
    policy:{owner},authenticate(req,res,next){if(!user)return res.sendStatus(401);req.user=user;next();},
    financeRead:createFinanceAuthorizationMiddleware('finance:read'),
    resolveIncome:async()=>null,reviewIncomeSource:()=>null,salesSource:()=>c.reader,
    resolveExpense:async()=>null,listReviewExpenses:async()=>[],
    getServices:async()=>({register:{lifecycle:{},incomeCandidates(){},expenseLinks(){}},
      inspect:async()=>({sales:shadow?'readable':'missing',invoices:'missing'})})
  };
  app.use('/on',createGedRouter({...config,paymentReviewEnabled:true}));
  app.use('/off',createGedRouter({...config,paymentReviewEnabled:false}));
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  const request=async(status,path='/on/payment-reviews/sales',method='GET')=>{
    const r=await fetch('http://127.0.0.1:'+server.address().port+path,{method,headers:{Origin:'https://seneswiss-group.com'}});
    assert.equal(r.status,status);
    assert.match(r.headers.get('cache-control'),/no-store/);
    if(status===200)return r.json();
  };
  await request(401);
  for(const change of [{id:'other'},{tenantId:'other'},{permissions:[]},{authProvider:'legacy'}]){
    user={...principal,...change};await request(403);
  }
  user=principal;
  await request(404,'/off/payment-reviews/sales');
  await request(400,'/on/payment-reviews/sales?owner=other');
  for(const method of ['POST','PUT','PATCH','DELETE'])await request(404,undefined,method);
  shadow=true;await request(409);shadow=false;
  assert.equal(c.reads,0);
  assert.deepEqual(await request(200),{success:true,readOnly:true,canConfirm:false,sales:[]});
  c.items=[sale,invoice];assert.equal((await request(200)).sales.length,1);
  c.items.push(sale);await request(409);
  assert.deepEqual((await request(200,'/on/payment-reviews')).expenses,[]);
});
