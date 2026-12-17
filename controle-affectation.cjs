'use strict'
// Private, read-only adapter for the FIRST dossier only. No route, no credentials,
// no table creation, no reservation, no user decision. All dependencies injected.
const {createHash}=require('node:crypto')
const project='mon-projet-data-2sg',dataset='m3s_2sg',prefix='cb2_registres_v1_'
const schema='scope_hash sale_id source_hash event_json'.split(' ')
const hash=s=>createHash('sha256').update(JSON.stringify(s)).digest('hex')
const isHash=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x)
const key=x=>typeof x==='string'&&/^[a-z0-9][a-z0-9._:-]{0,127}$/i.test(x)&&!/(^|[._:-])(sim|demo|test|sandbox|fixture)([._:-]|$)/i.test(x)
const match=(a,b)=>a?.tenant===b?.tenant&&a?.owner===b?.owner&&isHash(a?.tenant)&&isHash(a?.owner)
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
const pack=(id,d)=>JSON.stringify([id,d.documentRole,d.externalReference,d.rootId,d.id,d.linkRevision])
function bind({bigquery:db,host,selection,salesReader}){
 if(selection?.environment!=='production'||!key(selection?.saleId)||db?.projectId!==project||
    !isHash(selection.scope?.owner)||!isHash(selection.scope?.tenant)||host?.source!==project+'.'+dataset+'.income')return async()=>false
 const scope=Object.freeze({...selection.scope}),id=selection.saleId
 const authorize=async()=>{
   const a=await host.authorizeRead(id)
   return a?.allowed===true&&a.environment==='production'&&a.saleId===id&&match(a.scope,scope)
 }
 const readTag=async()=>{
   const [m]=await db.dataset(dataset).table(prefix+'revue').getMetadata()
   const r=m.tableReference
   if(!r||r.projectId!==project||r.datasetId!==dataset||r.tableId!==prefix+'revue'||m.type!=='TABLE'||m.location!=='US'||
     m.expirationTime||m.timePartitioning||m.rangePartitioning||m.streamingBuffer||m.labels?.environment!=='production'||
     m.labels?.usage!=='cb2_revue_v1'||!m.etag||m.schema?.fields?.length!==4||
     !m.schema.fields.every((f,i)=>f.name===schema[i]&&f.type==='STRING'&&f.mode==='REQUIRED'))return null
   return m.etag
 }
 return async function unassignedAndCurrent(current,result,verified){
  try{
   if(!match(current,scope)||result?.saleId!==id||result.readOnly!==true||result.status!=='TO_REVIEW'||
      !key(result.customerId)||!key(result.invoiceRef)||!isHash(result.invoiceVersion)||
      result.amounts?.currency!=='XOF'||result.amounts.balance!==0||!Number.isSafeInteger(result.amounts.price)||
      result.amounts.price<=0||!Array.isArray(result.entries)||!result.entries.length||result.entries.length>100||
      verified?.size!==result.entries.length||new Set(result.entries.map(e=>e.id)).size!==result.entries.length||!await authorize())return false
   const before=await readTag()
   if(!before)return false
   const rows=await salesReader.read(scope)
   const found=rows.filter(s=>s.id===id)
   if(found.length!==1||found[0].price!==result.amounts.price||found[0].currency!=='XOF'||found[0].invoice?.reference!==result.invoiceRef)return false
   const s=found[0]
   // Preserve invoice precision from the sales reader. This check permits review only.
   if(!s.invoice.issuedAt||!s.acceptedAt)return false
   const refs=[result.invoiceRef],versions=[result.invoiceVersion],expected=[]
   for(const e of result.entries){
    const docs=verified.get(e.id),ref=e.operator+'/'+e.reference
    if(!key(e.id)||!key(e.reference)||typeof e.operator!=='string'||!e.operator.trim()||!isHash(e.receiptVersion)||!Array.isArray(docs)||docs.length!==2)return false
    refs.push(ref);versions.push(e.receiptVersion)
    const bill=docs.find(d=>d.documentRole==='invoice'),receipt=docs.find(d=>d.documentRole==='payment_receipt')
    if(bill?.externalReference!==result.invoiceRef||bill.id!==result.invoiceVersion||receipt?.externalReference!==ref||
       receipt.id!==e.receiptVersion||bill.rootId===receipt.rootId)return false
    for(const doc of docs){
     if(!isHash(doc.rootId)||!Number.isSafeInteger(doc.linkRevision)||doc.linkRevision<1)return false
     expected.push(pack(e.id,doc))
    }
   }
   if(new Set(refs).size!==refs.length||new Set(versions).size!==versions.length)return false
   const links=await host.register.incomeCandidates(scope,host.source,refs,versions)
   const actual=links.map(l=>pack(l.incomeId,{...l,id:l.versionId,rootId:l.documentId,linkRevision:l.revision}))
   if(JSON.stringify(expected.sort())!==JSON.stringify(actual.sort()))return false
   const [results]=await db.query({query,params:{scope:hash([scope.tenant,scope.owner]),sale:id,invoice:result.invoiceRef,
        version:result.invoiceVersion,customer:result.customerId,accepted:s.acceptedAt,issued:s.invoice.issuedAt,price:String(result.amounts.price)},
     location:'US',useLegacySql:false,useQueryCache:false,maximumBytesBilled:'60000000'})
   return results.length===1&&results[0].eligible===true&&before===await readTag()&&await authorize()
  }catch{return false}
 }
}
// Override any prior simulation callback. The existing examiner still re-reads income and GED proof bytes.
async function prepareFirst(examine,dependencies){
 const {host,selection}=dependencies
 return examine({...host,unassignedAndCurrent:bind(dependencies)},selection)
}
module.exports={bind,prepareFirst,query}
