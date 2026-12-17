'use strict';
// First production dossier only. A plan is not a database write. No route or
// job submission is registered for this transition while Finance is read-only.
const {digest,HASH,scopeFor}=require('./gedPrivatePolicy')
const {permissionsForUser,PERMISSIONS}=require('./financeAccess')
const project='mon-projet-data-2sg',dataset='m3s_2sg',prefix='cb2_registres_v1_'
const ensure=ok=>{ if(!ok)throw Error('REVIEW_REQUIRED') }
const table=k=>'`'+project+'.'+dataset+'.'+prefix+k+'`'
// A completely empty or unreadable table is not evidence of non-assignment.
// Allow only the scoped sentinel from the existing preview convention. Any
// decision, hold or unknown row in this scope ends this first-case review.
const query=[
 'WITH reviews AS (SELECT sale_id, source_hash, event_json FROM '+table('revue')+' WHERE scope_hash=@scope),',
 'sales AS (SELECT sale_id, customer_id, price, currency, accepted_at, acceptance_ref FROM '+table('vente')+' WHERE scope_hash=@scope AND sale_id=@sale),',
 'bills AS (SELECT sale_id, invoice_ref, ged_version, total, issued_at, currency, customer_id FROM '+table('facture')+' WHERE scope_hash=@scope AND (sale_id=@sale OR invoice_ref=@invoice OR ged_version=@version))',
 'SELECT (SELECT COUNT(*) FROM reviews)=1 AND',
 " (SELECT COUNTIF(sale_id='MUTEX' AND source_hash='v1' AND LENGTH(event_json)>0) FROM reviews)=1 AND",
 ' (SELECT COUNT(*) FROM sales)=1 AND (SELECT COUNT(*) FROM bills)=1 AND',
 ' (SELECT COUNT(*) FROM sales s JOIN bills b ON s.sale_id=b.sale_id AND s.customer_id=b.customer_id',
 "  WHERE s.customer_id=@customer AND s.currency='XOF' AND b.currency=s.currency AND s.price=@price AND b.total=s.price",
 '  AND s.accepted_at=@accepted AND b.issued_at=@issued AND b.invoice_ref=@invoice AND b.ged_version=@version)=1 AS eligible'
].join('\n')
const review=table('revue')
const statement=[
 'BEGIN TRANSACTION;',
 'IF NOT (',query,") THEN RAISE USING MESSAGE='REVIEW_REQUIRED'; END IF;",
 "UPDATE "+review+" SET event_json=@stamp WHERE scope_hash=@scope AND sale_id='MUTEX' AND source_hash='v1' AND event_json='initial';",
 "IF @@row_count != 1 THEN RAISE USING MESSAGE='ALREADY_PROCESSED'; END IF;",
 'INSERT INTO '+review+' (scope_hash,sale_id,source_hash,event_json)',
 'SELECT @scope,@sale,@versionHash,@event FROM UNNEST([1]) AS one',
 "WHERE NOT EXISTS (SELECT 1 FROM "+review+" WHERE scope_hash=@scope AND sale_id!='MUTEX');",
 "IF @@row_count != 1 THEN RAISE USING MESSAGE='ALREADY_PROCESSED'; END IF;",
 'COMMIT TRANSACTION;'
].join('\n')
const hash=values=>digest(JSON.stringify(values))
const code=s=>typeof s==='string'&&/^[a-z0-9][a-z0-9._:-]{0,127}$/i.test(s)&&
 !/(^|[._:-])(sim|demo|test|fixture|sandbox|mutex)([._:-]|$)/i.test(s)
const sha=s=>typeof s==='string'&&HASH.test(s)
// Only a server-side, rechecked dossier is accepted. Never trust a caller-supplied price or version.
function preview({policy,principal,selection,verified}){
 const rights=permissionsForUser(principal)
 ensure(rights.includes(PERMISSIONS.READ)&&rights.includes(PERMISSIONS.WRITE))
 const owner=scopeFor(policy,principal)
 const s=verified, ids=selection?.scope
 ensure(selection?.environment==='production'&&ids?.owner===owner.owner&&ids?.tenant===owner.tenant&&
   s?.sale===selection.saleId&&s?.status==='AWAITING_HUMAN'&&s?.readOnly===true&&s?.canConfirm===false&&
   s.currency==='XOF'&&s.balance===0&&s.checkedByServer===true&&s.registerState==='EMPTY')
 ensure([s.sale,s.customer,s.invoice].every(code)&&sha(s.version)&&sha(s.evidence)&&
   typeof s.accepted==='string'&&typeof s.issued==='string'&&
   Number.isFinite(Date.parse(s.accepted))&&Number.isFinite(Date.parse(s.issued))&&
   Number.isSafeInteger(s.price)&&s.price>0)
 const scope=hash([owner.tenant,owner.owner]),sale=s.sale
 const fields={scope,sale,customer:s.customer,invoice:s.invoice,version:s.version,price:String(s.price),
   accepted:s.accepted,issued:s.issued}
 const versionHash=hash([fields,s.evidence])
 return {fields,versionHash,stamp:hash(['cb2.first.v1',scope,sale,versionHash]),actor:owner.owner}
}
function proposal(ctx){
 const {fields,stamp}=preview(ctx)
 return Object.freeze({sale:fields.sale,stamp})
}
function prepare(ctx,choice){
 const {fields,stamp,versionHash,actor}=preview(ctx)
 ensure(choice&&Object.getPrototypeOf(choice)===Object.prototype&&
  Object.keys(choice).sort().join(',')==='action,checked,sale,stamp'&&choice.action==='CONFIRM'&&
  choice.checked===true&&choice.sale===fields.sale&&choice.stamp===stamp)
 const event=JSON.stringify({type:'CB2_FIRST_REVIEW_V1',action:'CONFIRMED',stamp,actor,versionHash,
   invoiceVersion:fields.version,evidence:ctx.verified.evidence,at:new Date().toISOString()})
 // One key for a sale, also when an acknowledgment was lost. Re-read before any retry.
 return Object.freeze({jobId:'cb2_first_'+hash([fields.scope,fields.sale]),query:statement,
   params:Object.freeze({...fields,stamp,versionHash,event})})
}

// The host reopens and verifies all evidence for BOTH steps. No data from a
// browser is accepted except the explicit acknowledgement of the reviewed version.
async function planFirstDecision({policy,principal,selection,readState,verifyDossier}, choice) {
  const scope = scopeFor(policy,principal)
  const rights = permissionsForUser(principal)
  ensure(rights.includes(PERMISSIONS.READ) && rights.includes(PERMISSIONS.WRITE))
  ensure(selection?.environment==='production' && code(selection.saleId) &&
    selection.scope?.owner===scope.owner && selection.scope?.tenant===scope.tenant)
  ensure(await readState(scope)==='EMPTY')
  const verified = await verifyDossier(selection)
  ensure(verified && await readState(scope)==='EMPTY')
  const ctx={policy,principal,selection,verified:{...verified,registerState:'EMPTY'}}
  return choice===undefined ? proposal(ctx) : prepare(ctx,choice)
}
module.exports={planFirstDecision};
