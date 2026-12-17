'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { Readable } = require('node:stream');
const { setImmediate: flush } = require('node:timers/promises');
const { digest } = require('../gedPrivatePolicy');
const { decisionReader } = require('../financeDecisionRead');
const { scheduleDecisionBackup, backupDecisions } = require('../financeDecisionBackup');

const scope = { tenant: digest('org'), owner: digest('account') };
const scopeHash = digest(JSON.stringify([scope.tenant, scope.owner]));
const guard = { scope_hash: scopeHash, sale_id:'MUTEX', source_hash:'v1', event_json:'initial' };
const entry = { scope_hash:scopeHash, sale_id:'example', source_hash:digest('data'), event_json:'example' };
const projectId = 'mon-projet-data-2sg', datasetId = 'm3s_2sg';
function sourceFor(state) {
  const bigquery = {
    dataset: () => ({ table: tableId => ({ getMetadata: async () => [{
      type:'TABLE', etag:state.version, location:'US', tableReference:{ projectId, datasetId, tableId },
      labels:{ usage:'cb2_revue_v1',environment:'production',module:'finances' },
      schema:{ fields:Object.keys(guard).map(name=>({name,type:'STRING',mode:'REQUIRED'})) }
    }] }) }),
    async query({query,params}) {
      assert.match(query,/^SELECT .*event_json/);
      assert.match(query,/WHERE scope_hash = @scope/);
      assert.equal(params.scope,scopeHash);
      if (state.race) state.version='new';
      return [state.rows];
    }
  };
  return decisionReader({bigquery,projectId,datasetId});
}
async function stores() {
  const { createPrivateObjectStore, createDecisionBackupStore } = await import('../gedPrivateStorage.mjs');
  const objects = new Map(), name='sample-bucket';
  const target={bucketName:name,projectNumber:'1234',location:'EUROPE-WEST6',maxBytes:1024*1024};
  const bucket={ name, getMetadata:async()=>[{name,projectNumber:'1234',location:target.location,
    iamConfiguration:{publicAccessPrevention:'enforced',uniformBucketLevelAccess:{enabled:true}}}],
    file:(key,options)=>({
      async save(bytes,opts) {
        assert.equal(opts.preconditionOpts.ifGenerationMatch,0);
        if (objects.has(key)) throw Object.assign(Error('existing'),{code:412});
        objects.set(key,{bytes,metadata:{name:key,bucket:name,size:String(bytes.length),generation:'1',...opts.metadata}});
      },
      getMetadata:async()=>[objects.get(key).metadata],
      createReadStream(){
        assert.equal(options.generation,'1');
        return Readable.from([objects.get(key).bytes]);
      }
    })};
  return {objects, store:createDecisionBackupStore({bucket,target,enabled:true}),
    docs:createPrivateObjectStore({bucket,target,enabled:true})};
}

test('simultaneous boots, subsequent change, isolated keys and damaged copy',async()=>{
  const {objects,store,docs}=await stores();
  const state={version:'a',rows:[guard]},source=sourceFor(state);
  const run=()=>backupDecisions(source,scope,store);
  assert.deepEqual((await Promise.all([run(),run()])).sort(),['created','verified']);
  const [key]=objects.keys();
  await assert.rejects(docs.putIfAbsent({key,bytes:Buffer.from('x')}),/INVALID_OBJECT_KEY/);
  await assert.rejects(store.putIfAbsent({key:'ged-private/v1/'+[scope.tenant,scope.owner,digest('x')].join('/'),
    bytes:Buffer.from('x')}),/INVALID_OBJECT_KEY/);
  state.rows.push(entry);
  assert.equal(await run(),'created');
  assert.equal(objects.size,2);
  assert.equal(JSON.parse(objects.get(key).bytes).rows.length,1);
  const latest=[...objects.values()][1];
  assert.equal(JSON.parse(latest.bytes).rows.length,2);
  latest.bytes[0]^=1;
  await assert.rejects(run(),/STORAGE_INTEGRITY_FAILED/);
  assert.equal(objects.size,2);
});

test('no partial or cross-owner snapshot, even if the register changes during the copy',async()=>{
  const {objects,store}=await stores();
  for (const rows of [[],[entry],[guard,guard],[guard,entry,entry],[guard,{...entry,scope_hash:digest('other')}],
    [guard,...Array.from({length:101},(_,i)=>({...entry,sale_id:String(i)}))]]) {
    await assert.rejects(backupDecisions(sourceFor({version:'a',rows}),scope,store));
  }
  await assert.rejects(backupDecisions(sourceFor({version:'a',rows:[guard],race:true}),scope,store));
  assert.equal(objects.size,0);
});

test('Zurich daily run survives both clock changes and waits 15 minutes on failure',async()=>{
  let now, tick, attempts=0;
  const events=[];
  const move=async t=>{ now=new Date(t+'Z');await tick(); };
  now=new Date('2026-03-28T05:00:00Z');
  scheduleDecisionBackup(async()=>{
    attempts++;
    if(attempts===2) throw Error('private');
    return 'verified';
  },x=>events.push(x),{now:()=>now,every:(f,n)=>{tick=f;assert.equal(n,60000);return {unref(){}};}});
  await flush();
  await move('2026-03-28T23:00');await move('2026-03-29T01:44');
  assert.equal(attempts,1);
  await move('2026-03-29T01:45');await move('2026-03-29T01:59');
  assert.equal(attempts,2);
  await move('2026-03-29T02:00');await move('2026-03-29T02:01');
  assert.equal(attempts,3);
  await move('2026-10-25T01:45');await move('2026-10-25T02:44');
  assert.equal(attempts,3);
  await move('2026-10-25T02:45');
  assert.equal(attempts,4);
  assert.deepEqual(events.map(e=>e.result),['verified','unavailable','verified','verified']);
  assert.ok(!JSON.stringify(events).includes('private'));
});
