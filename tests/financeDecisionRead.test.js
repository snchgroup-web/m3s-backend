'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { once } = require('node:events');
const { decisionReader, readDecisionState } = require('../financeDecisionRead');
const { digest, ownerScope, scopeFor } = require('../gedPrivatePolicy');
const { createGedRouter } = require('../gedPrivate');
const { createFinanceAuthorizationMiddleware } = require('../financeAccess');
const projectId = 'mon-projet-data-2sg', datasetId = 'm3s_2sg';
const policy = {owner:{userId:'example',organizationId:'organisation'}};
const who = {id:'example',tenantId:'organisation',authProvider:'google',permissions:['finance:read'],financePermissionsExplicit:true};
const scope = ownerScope(policy);
function setup() {
  const state = { reads: 0, results:[{unique_control:true,initial_control:true,control_only:true}] };
  const bigquery = {
    dataset(id) {
      assert.equal(id,datasetId);
      return { table(tableId) {
        assert.equal(tableId,'cb2_registres_v1_revue');
        return {async getMetadata(){
          return [{ etag:'stable',type:'TABLE',location:'US',tableReference:{projectId,datasetId,tableId},
            labels:{environment:'production',module:'finances',usage:'cb2_revue_v1'},
            schema:{fields:['scope_hash','sale_id','source_hash','event_json'].map(name => ({name,type:'STRING',mode:'REQUIRED'}))},
            ...state.change }];
        }};
      }};
    },
    async query(opts) {
      state.reads++;
      assert.equal(opts.params.scope,digest(JSON.stringify([digest('organisation'),digest('example')])));
      assert.match(opts.query,/WHERE scope_hash = @scope$/);
      assert.match(opts.query,/^SELECT COUNTIF/);
      assert.doesNotMatch(opts.query,/INSERT|MERGE|UPDATE|DELETE|CREATE|DROP|;/i);
      assert.equal(opts.useQueryCache,false);
      if(state.race) state.change={etag:'changed'};
      return [state.results];
    }
  };
  state.source=()=>decisionReader({bigquery,projectId,datasetId});
  return state;
}

test('distinguish the unique initial control from activity, malformed results and changed metadata', async()=>{
  const s=setup(), read=()=>readDecisionState(s.source,scope);
  assert.deepEqual(scopeFor(policy,who),scope);
  assert.equal(await read(),'EMPTY');
  s.results[0].control_only=false;
  assert.equal(await read(),'REVIEW_REQUIRED');
  s.results[0].control_only=true;
  s.results[0].initial_control=false;
  assert.equal(await read(),'REVIEW_REQUIRED');
  s.results[0].unique_control=false;
  assert.equal(await read(),'UNAVAILABLE');
  s.results=[];
  assert.equal(await read(),'UNAVAILABLE');
  s.results=[{unique_control:true,initial_control:true,control_only:true}];
  s.race=true;
  assert.equal(await read(),'UNAVAILABLE');
  const reads=s.reads;
  for (const change of [{labels:{}},{schema:{}},{expirationTime:'123'},{timePartitioning:{}},{streamingBuffer:{}},{type:'VIEW'}]){
    s.change=change;
    assert.equal(await read(),'UNAVAILABLE');
  }
  assert.equal(s.reads,reads);
  assert.equal(await readDecisionState(s.source,{}),'UNAVAILABLE');
  assert.throws(()=>decisionReader({projectId,datasetId:'other'}));
});

test('decision state travels only with an authorized scoped sales GET and exposes no event',async t=>{
  const s=setup(), app=express();
  let user=who;
  app.use(createGedRouter({policy,authenticate(req,res,next){req.user=user;next();},
    financeRead:createFinanceAuthorizationMiddleware('finance:read'),resolveIncome:async()=>null,
    reviewIncomeSource:()=>null,paymentReviewEnabled:true,salesSource:()=>({read:async()=>[]}),
    decisionSource:s.source,getServices:async()=>({register:{incomeCandidates(){},lifecycle:{}},
      inspect:async()=>({sales:'missing',invoices:'missing'})})}));
  const server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  const get=(path='',method='GET')=>fetch('http://127.0.0.1:'+server.address().port+'/payment-reviews/sales'+path,
    {method,headers:{Origin:'https://seneswiss-group.com'}});
  for (const change of [{tenantId:'other'},{id:'other'},{permissions:[]}]){
    user={...who,...change};
    assert.equal((await get()).status,403);
  }
  user=who;
  assert.equal((await get('?scope=x')).status,400);
  assert.equal((await get('','POST')).status,404);
  assert.equal(s.reads,0);
  const res=await get();
  assert.match(res.headers.get('cache-control'),/no-store/);
  assert.deepEqual(await res.json(),{success:true,sales:[],decisionRegister:'EMPTY',readOnly:true,canConfirm:false});
  s.results=[];
  assert.equal((await (await get()).json()).decisionRegister,'UNAVAILABLE');
});
