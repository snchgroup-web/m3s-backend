'use strict';

const { digest, HASH } = require('./gedPrivatePolicy');
const start = Date.parse('2026-12-18T02:45:00Z');
const first = start + 5 * 60_000;
const last = start + 35 * 60_000;
const stop = Date.parse('2026-12-18T23:00:00Z');
const base = 'controles/cb2/2026-12-18/';
const receipt = base + 'passage.json';
const report = base + 'resultat.txt';
const codes = {
  CONFORME: 'Passage quotidien confirmé. Copie privée relue et identique au registre.',
  RATTRAPAGE: 'Copie vérifiée après un redémarrage ou un retard. Horaire habituel non confirmé.',
  ECART: 'La preuve ou la copie ne correspond pas au registre contrôlé. Vérification nécessaire.',
  INCONCLUSIF: 'Preuve du passage quotidien absente ou inaccessible. Consulter les traces du serveur.'
};
const corrupt = () => { throw Object.assign(Error('CHECK_INTEGRITY'), { code: 'CHECK_INTEGRITY' }); };
const permanent = new Set(['CHECK_INTEGRITY', 'STORAGE_INTEGRITY_FAILED', 'OBJECT_CONFLICT']);
const inWindow = t => t >= start && t < stop;

// Only the two technical records below are accepted. Never read arbitrary GED keys.
async function evidence(bucket) {
  const [b] = await bucket.getMetadata();
  if (bucket.name !== 'm3s-ged-prive-mon-projet-data-2sg' || b.name !== bucket.name ||
      b.projectNumber !== '39747051341' || b.location !== 'EUROPE-WEST6' ||
      b.iamConfiguration?.uniformBucketLevelAccess?.enabled !== true ||
      b.iamConfiguration?.publicAccessPrevention !== 'enforced') throw Error('STORAGE_UNAVAILABLE');
  async function read(key) {
    if (key !== receipt && key !== report) corrupt();
    let m;
    try { [m] = await bucket.file(key).getMetadata(); }
    catch (e) { if (Number(e.code) === 404) return null; throw e; }
    if (m.bucket !== bucket.name || m.name !== key || !/^[1-9][0-9]{0,29}$/.test(m.generation) ||
        !(Number(m.size) > 0 && Number(m.size) <= 4096) || m.contentEncoding ||
        !inWindow(Date.parse(m.timeCreated)) || !HASH.test(m.metadata?.sha256)) corrupt();
    const [data] = await bucket.file(key, { generation:m.generation }).download({
      validation:'crc32c', decompress:false
    });
    if (data.length !== Number(m.size) || digest(data) !== m.metadata.sha256) corrupt();
    return { text:data.toString('utf8'), created:Date.parse(m.timeCreated) };
  }
  async function put(key, text) {
    const data = Buffer.from(text);
    if ((key !== receipt && key !== report) || data.length > 4096) corrupt();
    try {
      await bucket.file(key).save(data, {resumable:false,validation:'crc32c',
        preconditionOpts:{ifGenerationMatch:0},
        metadata:{contentType:key === report ? 'text/plain; charset=utf-8' : 'application/json',
          cacheControl:'private, no-store',metadata:{sha256:digest(data)}}});
    } catch(e) { if(Number(e.code) !== 412) throw e; }
    const obj=await read(key);
    if (!obj) throw Error('RETRY');
    return obj;
  }
  return { read, put };
}

// A successful nightly verification may reuse an older generation. Require a
// fresh receipt from the successful run, even if the bytes have not changed.
async function recordRun(bucket, run, saved, now = Date.now()) {
  if (!inWindow(run?.started) || !inWindow(now) || run.started > now) return;
  const proof = await evidence(bucket);
  await proof.put(receipt, JSON.stringify({started:run.started, finished:now, trigger:run.trigger,
    generation:saved.generation, sha256:saved.sha256, size:saved.size}));
}

async function compare(proof, store, snapshot, now) {
  const marker = await proof.read(receipt);
  if (!marker) return 'INCONCLUSIF';
  let r;
  try { r=JSON.parse(marker.text); } catch { return 'ECART'; }
  if (!inWindow(r?.started) || !Number.isSafeInteger(r.started) || !Number.isSafeInteger(r.finished) ||
      r.finished < r.started || r.finished > now || r.finished > marker.created + 5000 ||
      marker.created > now + 5000 || !['boot','daily'].includes(r.trigger) ||
      !HASH.test(r.sha256) || !/^[1-9][0-9]{0,29}$/.test(r.generation) ||
      !Number.isSafeInteger(r.size) || r.size <= 0) return 'ECART';
  const bytes=await store.get({key:'backups/cb2/decisions-v1/'+r.sha256+'.bin',
    generation:r.generation, size:r.size, sha256:r.sha256});
  if (bytes.length!==r.size || digest(bytes)!==r.sha256 || !bytes.equals(await snapshot())) return 'ECART';
  return r.trigger==='daily' && r.started<first && r.finished<first ? 'CONFORME' : 'RATTRAPAGE';
}

function extract(result) {
  const code=result.text.split('\n')[0];
  if (result.created<first || !Object.hasOwn(codes,code)) corrupt();
  return {code, hash:digest(result.text), created:result.created};
}

async function checkOnce({bucket,store,snapshot}, now=Date.now()) {
  if (now < first || now >= stop) return null;
  const proof=await evidence(bucket);
  const existing=await proof.read(report);
  if (existing) return extract(existing);
  let code;
  try { code=await compare(proof,store,snapshot,now); }
  catch(e) { code=permanent.has(e.code)?'ECART':'INCONCLUSIF'; }
  if (code==='INCONCLUSIF' && now<last) return null;
  const local=new Intl.DateTimeFormat('fr-CH',{timeZone:'Europe/Zurich',hour:'2-digit',minute:'2-digit'}).format(now);
  const text=[code,'2SG Suivi des paiements · Tâche 09 · 18 décembre 2026',
    'Contrôle de la sauvegarde de 03 h 45 à '+local+' (Zurich).',codes[code],
    'Contrôle en lecture seule. Aucune décision financière soumise.',''].join('\n');
  return extract(await proof.put(report,text));
}

// Poll only during the one-day window. Deduplication also survives restarts.
function scheduleCheck(check, publish, log, { now=Date.now, every=setInterval } = {}) {
  if (now()>=stop) return;
  let busy=false, done=false, next=first;
  async function tick(){
    const at=now();
    if (done || busy || at<next) return;
    if (at>=stop) { clearInterval(timer); return; }
    busy=true;
    try {
      const result=await check();
      if (result) {
        await publish(result);
        done=true;
        clearInterval(timer);
        log({state:result.code});
      } else next=Math.min(last,at+5*60_000);
    } catch {
      next=at+3*60_000;
      log({state:'retry'});
    } finally { busy=false; }
  }
  const timer=every(tick,60_000);
  timer.unref();
  void tick();
  log({state:'armed',first:'2026-12-18T02:50:00Z',stop:'2026-12-18T23:00:00Z'});
  return timer;
}

// Read-only relay to the existing private follow-up. No table, no financial
// query, no cloud credential or storage URL passed to the document.
async function publishStatus(db, result) {
  if (db.projectId!=='mon-projet-data-2sg' || !Object.hasOwn(codes,result.code) ||
      !HASH.test(result.hash) || result.created<first || result.created>=stop) corrupt();
  const jobId='cb2_controle_20261218_v1', location='US';
  let job;
  try {
    [job]=await db.createQueryJob({jobId, location, useLegacySql:false, useQueryCache:false,
      query:'SELECT @verdict AS verdict, @empreinte AS empreinte, @instant AS instant',
      params:{verdict:result.code,empreinte:result.hash,instant:new Date(result.created).toISOString()},
      labels:{usage:'cb2_controle_18'}});
  } catch(e) {
    if (Number(e.code)!==409) throw e;
    job=db.job(jobId,{location});
  }
  const [rows]=await job.getQueryResults();
  if (rows?.length!==1 || rows[0].verdict!==result.code || rows[0].empreinte!==result.hash ||
      rows[0].instant!==new Date(result.created).toISOString()) corrupt();
}

module.exports={recordRun,checkOnce,scheduleCheck,publishStatus};
