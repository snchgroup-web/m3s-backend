'use strict'
// Candidate only. Pure dependency injection. No network client, HTTP route or job executor.
// Source reads and access checks are performed afresh on each call.
const hash=value=>require('node:crypto').createHash('sha256').update(JSON.stringify(value)).digest('hex')
const check=ok=>{if(!ok)throw Error('REVIEW_REQUIRED')}
function bridge({selection,host,bigquery,salesReader,bind,examine}){
 const fixed=selection&&Object.freeze({saleId:selection.saleId,environment:selection.environment,scope:Object.freeze({...selection.scope})})
 return async function verifyDossier(target){
  check(fixed&&fixed.environment==='production'&&target?.environment===fixed.environment&&target.saleId===fixed.saleId&&
   target.scope?.tenant===fixed.scope.tenant&&target.scope?.owner===fixed.scope.owner)
  let sale,billing,paired,comparison
  const reads={
   ...host,
   async readCommercial(scope,id){
    const packet=await host.readCommercial(scope,id)
    check(packet.sales.length===1&&packet.sales[0].id===id)
    sale=structuredClone(packet.sales[0])
    return packet
   },
   async readBilling(scope,id){
    const packet=await host.readBilling(scope,id)
    billing=structuredClone(packet)
    return packet
   }
  }
  const current=bind({selection:fixed,host:reads,bigquery,salesReader:{async read(scope){
   const rows=await salesReader.read(scope)
   paired=structuredClone(rows.find(r=>r.id===fixed.saleId))
   return rows
  }}})
  reads.unassignedAndCurrent=async(scope,result,verified)=>{
   if(!await current(scope,result,verified))return false
   check(result.duplicates===0&&result.payments===result.entries.length&&billing.movements.length===result.payments)
   check(sale?.id===result.saleId&&sale.customerId===result.customerId&&sale.price===result.amounts.price)
   const acceptance=sale.acceptanceRef
   check(typeof acceptance==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(acceptance))
   const payments=result.entries.map(e=>{
    const m=billing.movements.filter(x=>x.receiptVersion===e.receiptVersion)
    check(m.length===1&&m[0].ref===e.reference&&m[0].operateur===e.operator)
    const links=verified.get(e.id).map(d=>[d.documentRole,d.rootId,d.id,d.linkRevision,d.externalReference])
    links.sort((x,y)=>x[0].localeCompare(y[0]))
    return [e.id,e.operator,e.reference,m[0].paidOn,m[0].type,e.gross,e.fees,links]
   })
   payments.sort((x,y)=>x[0]<y[0]?-1:x[0]>y[0]?1:0)
   const evidence=hash(['cb2.review.input.v1',host.source,acceptance,paired.acceptedAt,paired.invoice.issuedAt,
    result.saleId,result.customerId,result.invoiceRef,result.invoiceVersion,payments])
   comparison={sale:result.saleId,customer:result.customerId,invoice:result.invoiceRef,version:result.invoiceVersion,
    accepted:paired.acceptedAt,issued:paired.invoice.issuedAt,evidence,price:result.amounts.price,currency:result.amounts.currency,
    balance:result.amounts.balance}
   return true
  }
  const ready=await examine(reads,fixed)
  check(ready.status==='AWAITING_REVIEW'&&ready.readOnly===true&&ready.canConfirm===false&&
   ready.productionEnabled===false&&comparison&&ready.amounts.price===comparison.price&&ready.amounts.balance===0)
  return Object.freeze({...comparison,status:'AWAITING_HUMAN',checkedByServer:true,readOnly:true,canConfirm:false})
 }
}
module.exports={bridge}
