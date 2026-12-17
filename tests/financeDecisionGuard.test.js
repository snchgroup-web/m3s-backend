'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { digest, ownerScope } = require('../gedPrivatePolicy');
const { decisionReader } = require('../financeDecisionRead');
const policy = {owner:{userId:'example',organizationId:'workshop'}};
const principal = {id:'example',tenantId:'workshop',authProvider:'google',
  permissions:['finance:read','finance:write'],financePermissionsExplicit:true};
const selection = {scope:ownerScope(policy),environment:'production',saleId:'EX-1'};
const dossier = {sale:'EX-1',customer:'CLIENT-1',invoice:'INVOICE-1',status:'AWAITING_HUMAN',
  readOnly:true,canConfirm:false,checkedByServer:true,currency:'XOF',balance:0,price:300,
  version:digest('invoice'),evidence:digest('linked evidence'),
  accepted:'2026-12-12T01:00:00.000Z',issued:'2026-12-12'};

function fixture() {
  let calls=0;
  const reader=decisionReader({projectId:'mon-projet-data-2sg',datasetId:'m3s_2sg',
    bigquery:{dataset:()=>({table:()=>({})})}});
  const state={reader,policy,principal,selection,verifyDossier:async()=>dossier};
  reader.read=async scope=>{
    assert.deepEqual(scope,selection.scope);
    calls++;
    return state.stopAt === calls ? 'REVIEW_REQUIRED' : 'EMPTY';
  };
  return state;
}
test('first approval is bound to the displayed evidence and only produces a plan',async()=>{
  const f=fixture(), review=()=>f.reader.planFirstDecision(f);
  const choice={...await review(),action:'CONFIRM',checked:true};
  assert.deepEqual(Object.keys(choice).sort(),['action','checked','sale','stamp']);
  const prepare=body=>f.reader.planFirstDecision(f,body);
  const first=await prepare(choice);
  assert.equal(first.jobId,(await prepare(choice)).jobId);
  assert.match(first.query,/^BEGIN TRANSACTION;/);
  assert.match(first.query,/event_json='initial'/);
  assert.match(first.query,/COMMIT TRANSACTION;$/);
  assert.equal((first.query.match(/@@row_count != 1/g)||[]).length,2);
  assert.equal((first.query.match(/(?:UPDATE|INSERT INTO) `[^`]+_revue`/g)||[]).length,2);
  for(const extra of [{checked:false},{sale:'OTHER'},{price:1},{stamp:null}])
    await assert.rejects(prepare({...choice,...extra}));
  f.verifyDossier=async()=>({...dossier,evidence:digest('new revision')});
  await assert.rejects(prepare(choice));
  assert.equal(first.jobId,(await prepare({...choice,...await review()})).jobId);
});

test('changed register, missing selection or unauthorized principal cannot prepare a command',async()=>{
  const f=fixture(), run=()=>f.reader.planFirstDecision(f);
  f.stopAt=2;
  await assert.rejects(run());
  f.principal={...principal,permissions:['finance:read']};
  await assert.rejects(run());
  f.principal={...principal,id:'different'};
  await assert.rejects(run());
  f.principal=principal;
  f.selection=null;
  await assert.rejects(run());
});
