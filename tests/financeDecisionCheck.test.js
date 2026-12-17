'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {setImmediate: flush} = require('node:timers/promises');
const {digest} = require('../gedPrivatePolicy');
const {backupDecisions} = require('../financeDecisionBackup');
const {recordRun,checkOnce,scheduleCheck,publishStatus} = require('../financeDecisionCheck');
const start = Date.parse('2026-12-18T02:45:00Z');
const min=60_000, first=start+5*min, last=start+35*min;

function fixture() {
  const content = Buffer.from('synthetic bytes');
  const saved={generation:'123',size:content.length,sha256:digest(content)};
  const objects = new Map();
  const state={at:start+2000,reads:0};
  const bucket={name:'m3s-ged-prive-mon-projet-data-2sg',
    async getMetadata(){
      return [{name:this.name,projectNumber:'39747051341',location:'EUROPE-WEST6',
        iamConfiguration:{uniformBucketLevelAccess:{enabled:true},publicAccessPrevention:'enforced'}}];
    },
    file(key,opts) {
      return {
        async save(data,o) {
          assert.equal(o.preconditionOpts.ifGenerationMatch,0);
          if(objects.has(key)) throw Object.assign(Error(),{code:412});
          objects.set(key,{data,m:{...o.metadata,name:key,bucket:bucket.name,generation:'456',
            size:String(data.length),timeCreated:new Date(state.at).toISOString()}});
        },
        async getMetadata(){
          if(!objects.has(key)) throw Object.assign(Error(),{code:404});
          return [objects.get(key).m];
        },
        async download(){
          assert.equal(opts.generation,'456');
          return [objects.get(key).data];
        }
      };
    }};
  const store={
    async get(r) {
      assert.deepEqual(r,{...saved,key:'backups/cb2/decisions-v1/'+saved.sha256+'.bin'});
      state.reads++;
      if (state.offline) throw Error('unavailable');
      return state.changed ? Buffer.from('changed') : content;
    },
    async putIfAbsent({key}) { return {...saved,key,created:false}; }
  };
  const snapshot=async()=>content;
  const record=(started=start,trigger='daily')=>backupDecisions({snapshot},{},store,
    entry=>recordRun(bucket,{started,trigger},entry,state.at));
  const check=async at=>{ state.at=at;return checkOnce({bucket,store,snapshot},at); };
  return {objects,state,record,check};
}

test('a boot the previous evening is not a daily proof, even for identical data',async()=>{
  const f=fixture();
  await f.record(start-5*60*min,'boot');
  assert.equal(f.objects.size,0);
  assert.equal(await f.check(first-1),null);
  assert.equal(await f.check(first),null);
  assert.equal(await f.check(last-min),null);
  assert.equal((await f.check(last)).code,'INCONCLUSIF');
  assert.equal(f.state.reads,0);
});

test('reused overnight copy, two monitors and a restart yield a single immutable report',async()=>{
  const f=fixture();
  await f.record();
  const [one,two]=await Promise.all([f.check(first),f.check(first)]);
  assert.equal(one.code,'CONFORME');
  assert.deepEqual(two,one);
  const count=f.state.reads;
  assert.ok(count>=1);
  assert.deepEqual(await f.check(last),one);
  assert.equal(f.state.reads,count);
  assert.equal(f.objects.size,2);
  assert.equal(await f.check(last+24*60*min),null);
});

test('mismatch, inaccessible object and delayed or startup recovery stay distinct',async()=>{
  const f=fixture(); await f.record(); f.state.changed=true;
  assert.equal((await f.check(first)).code,'ECART');
  const g=fixture();await g.record();g.state.offline=true;
  assert.equal(await g.check(first),null);
  assert.equal((await g.check(last)).code,'INCONCLUSIF');
  const h=fixture();h.state.at=start+16*min;await h.record(start+15*min);
  assert.equal((await h.check(last)).code,'RATTRAPAGE');
  const k=fixture();await k.record(start,'boot');
  assert.equal((await k.check(first)).code,'RATTRAPAGE');
  const broken=fixture();await broken.record();
  [...broken.objects.values()][0].data[0]^=1;
  assert.equal((await broken.check(first)).code,'ECART');
});

test('one-shot scheduling, bounded retry and repeatable status delivery with no finance SQL',async()=>{
  let now=start, tick,attempts=0,jobs=0,published;
  const f=fixture();await f.record();
  const db={projectId:'mon-projet-data-2sg',async createQueryJob(options){
    assert.equal(options.query,'SELECT @verdict AS verdict, @empreinte AS empreinte, @instant AS instant');
    if(jobs++>0) throw Object.assign(Error(),{code:409});
    published=options.params;
    return [{async getQueryResults(){throw Error('lost response');}}];
  },job(id){assert.equal(id,'cb2_controle_20261218_v1');return {async getQueryResults(){return [[published]];}};}};
  const logs=[];
  scheduleCheck(()=>{attempts++;return f.check(now);},r=>publishStatus(db,r),e=>logs.push(e),
    {now:()=>now,every:fn=>{tick=fn;return {unref(){}};}});
  await flush();assert.equal(attempts,0);
  now=first;await tick();
  assert.equal(logs.at(-1).state,'retry');
  now+=3*min;await tick();await tick();
  assert.equal(attempts,2);
  assert.equal(logs.at(-1).state,'CONFORME');
  assert.equal(f.state.reads,1);
  assert.equal(published.verdict,'CONFORME');
  assert.equal(scheduleCheck(null,null,null,{now:()=>start+24*60*min}),undefined);
});
