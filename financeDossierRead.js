'use strict';

// Private first-sale candidate. All context comes from the authenticated server.
// Only a preselected sale and receipt facts reviewed against the private originals.
// Never accept selection, amounts or GED identifiers from the HTTP client.
const {scopeFor,approvedDocument,digest,HASH}=require('./gedPrivatePolicy')
const {linkedSales}=require('./qualification/cb2/linkedSales')
const {bridge}=require('./first-bridge.cjs')
const {bind}=require('./controle-affectation.cjs')
const {examine}=require('./premiere-vente.cjs')
const {permissionsForUser,PERMISSIONS}=require('./financeAccess')
const {readDecisionState}=require('./financeDecisionRead')
const readonly={readOnly:true,canConfirm:false}
const deny=()=>{throw Error('CHECK_REQUIRED')}
const requireIt=value=>{if(!value)deny()}
const key=x=>typeof x==='string'&&/^[a-z0-9][a-z0-9._:-]{0,127}$/i.test(x)&&!/(^|[._:-])(sim|demo|test|fixture|sandbox|mutex)([._:-]|$)/i.test(x)
const day=x=>typeof x==='string'&&/^\d{4}-\d\d-\d\d$/.test(x)&&Number.isFinite(Date.parse(x))&&new Date(x).toISOString().slice(0,10)===x&&x<=new Date().toISOString().slice(0,10)
const eq=(a,b)=>a?.owner===b.owner&&a?.tenant===b.tenant
const unique=xs=>new Set(xs.map(s=>s.toUpperCase())).size===xs.length
const pin=x=>[x.incomeId,x.documentId,x.versionId,x.documentRole,x.externalReference,x.revision]
const linksHash=xs=>digest(JSON.stringify(xs.map(x=>JSON.stringify(pin(x))).sort()))
function receiptValid(p){
 return key(p.incomeId)&&typeof p.operator==='string'&&/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,35}$/.test(p.operator)&&p.operator.trim()===p.operator&&
  key(p.reference)&&day(p.paidOn)&&HASH.test(p.receiptVersion)&&['Paiement','Acompte','Solde','Complément'].includes(p.type)&&
  p.currency==='XOF'&&p.basis==='gross'&&Number.isSafeInteger(p.gross)&&p.gross>0&&Number.isSafeInteger(p.fees)&&p.fees>=0&&p.fees<p.gross
}
async function readDossier({firstReview,req,policy,services,salesReader,sales,reader,resolveIncome,decisionSource,documents,reference}){
 if(!firstReview)return null
 let stage='CHECK_SELECTION',saleId=null
 const stop=()=>({...readonly,status:stage,...(saleId?{saleId}:{})})
 try{
  const scope=scopeFor(policy,req.user)
  function authorized(){
   return eq(req.gedScope,scope)&&eq(scopeFor(policy,req.user),scope)&&permissionsForUser(req.user).includes(PERMISSIONS.READ)
  }
  requireIt(authorized()&&policy?.owner)
  const input=await firstReview.select(scope)
  if(!input)return null
  const {saleId:id,scope:owner,payments,previousIncomeIds}=structuredClone(input)
  requireIt(key(id)&&eq(owner,scope)&&input.environment==='production')
  const hits=sales.filter(s=>s.id.toUpperCase()===id.toUpperCase())
  requireIt(hits.length===1&&hits[0].id===id)
  saleId=id
  const selection={scope,environment:'production',saleId}
  stage='CHECK_DECISION'
  requireIt(await readDecisionState(decisionSource,scope)==='EMPTY')
  stage='CHECK_INVOICE'
  const s=await salesReader.selected(scope,saleId)
  const summary=hits[0],inv=s?.invoice
  requireIt(inv&&s.id===id&&s.acceptedAt===summary.acceptedAt&&key(s.customerId)&&key(s.acceptanceRef)&&
   s.currency==='XOF'&&s.price===summary.price&&inv.reference===summary.invoice?.reference&&inv.issuedAt===summary.invoice.issuedAt&&
   key(inv.reference)&&typeof inv.version==='string'&&HASH.test(inv.version)&&day(inv.issuedAt.slice(0,10)))
  requireIt(sales.filter(row=>row.invoice?.reference.toUpperCase()===inv.reference.toUpperCase()).length===1)
  stage='CHECK_RECEIPTS'
  // A reading of the documents is required. No inferred refund, credit or absent fee.
  requireIt(input.receiptsReviewed===true&&input.refunds===0&&input.credits===0&&
    input.invoiceVersion===inv.version&&input.invoiceRef===inv.reference&&input.acceptanceRef===s.acceptanceRef)
  requireIt(Array.isArray(payments)&&payments.length>0&&payments.length<=100&&payments.every(receiptValid))
  requireIt(unique(payments.map(p=>p.operator+'/'+p.reference))&&unique(payments.map(p=>p.incomeId))&&
   unique([inv.version,...payments.map(p=>p.receiptVersion)]))
  requireIt(Array.isArray(previousIncomeIds)&&!payments.some(p=>previousIncomeIds.includes(p.incomeId.toUpperCase())))
  stage='CHECK_AMOUNT'
  const gross=payments.reduce((n,p)=>n+p.gross,0),fees=payments.reduce((n,p)=>n+p.fees,0)
  requireIt(Number.isSafeInteger(gross)&&gross===s.price&&Number.isSafeInteger(fees))
  const {register,storage}=services
  requireIt(reader.source==='mon-projet-data-2sg.m3s_2sg.income')
  const refs=[inv.reference,...payments.map(p=>p.operator+'/'+p.reference)]
  const versions=[inv.version,...payments.map(p=>p.receiptVersion)]
  const getLinks=()=>register.incomeCandidates(scope,reader.source,refs,versions)
  stage='CHECK_LINKS'
  const links=structuredClone(await getLinks())
  // A shared invoice is counted once. Every income has its own current receipt.
  requireIt(links.length===payments.length*2)
  const byId=new Map()
  let sharedRoot
  for(const p of payments){
   const match=links.filter(l=>l.incomeId===p.incomeId)
   requireIt(match.length===2)
   const bill=match.find(l=>l.documentRole==='invoice'),doc=match.find(l=>l.documentRole==='payment_receipt')
   requireIt(bill?.versionId===inv.version&&bill.externalReference===inv.reference&&doc?.versionId===p.receiptVersion&&
    doc.externalReference===p.operator+'/'+p.reference&&bill.documentId!==doc.documentId&&
    (!sharedRoot||sharedRoot===bill.documentId))
   sharedRoot=bill.documentId
   byId.set(p.incomeId,p)
  }
  requireIt(unique([sharedRoot,...links.filter(l=>l.documentRole==='payment_receipt').map(l=>l.documentId)]))
  const objects=new Map(),incomeRows=new Map()
  const readIncome=async(id)=>{
   const ownerRow=await resolveIncome(id)
   requireIt(ownerRow?.id===id&&ownerRow.source===reader.source)
   const amount=await reader.read(id)
   requireIt(amount?.original_currency==='XOF'&&amount.total_received===byId.get(id)?.gross)
   const {original_currency,total_received,equivalent_cfa,equivalent_chf,conversion_source}=amount
   return {id,source:reader.source,amount_contract_version:2,source_amounts:{original_currency,total_received,equivalent_cfa,equivalent_chf,conversion_source}}
  }
  const host={
   linkedSales,previousIncomeIds,register,source:reader.source,
   authorizeRead:async target=>({...selection,allowed:target===id&&authorized()}),
   readCommercial:async (sc,target)=>{
    requireIt(target===id&&eq(sc,scope))
    return {scope,complete:true,customers:[{id:s.customerId}],sales:[{id,customerId:s.customerId,status:'accepted',currency:s.currency,price:s.price,acceptanceRef:s.acceptanceRef}]}
   },
   readBilling:async(sc,target)=>{
    requireIt(target===id&&eq(sc,scope))
    return {scope,complete:true,invoices:[{reference:inv.reference,saleId:id,customerId:s.customerId,status:'issued',
     versionId:inv.version,total:s.price,currency:s.currency,linkCount:payments.length}],
     movements:payments.map(p=>({invoiceRef:inv.reference,saleId:id,currency:p.currency,basis:p.basis,operateur:p.operator,
       ref:p.reference,montant:p.gross,frais:p.fees,receiptVersion:p.receiptVersion,type:p.type,paidOn:p.paidOn}))}
   },
   resolveIncome:async(sc,incomeId)=>{
    requireIt(eq(sc,scope)&&byId.has(incomeId)&&authorized())
    stage='CHECK_INCOME'
    const row=await readIncome(incomeId)
    incomeRows.set(incomeId,JSON.stringify(row))
    stage='CHECK_DOCUMENTS'
    const docs=await documents(row)
    requireIt(docs.length===2)
    return {...row,documents:docs}
   },
   readProofDigest:async(sc,incomeId,root,version,revision)=>{
    stage='CHECK_DOCUMENTS'
    requireIt(eq(sc,scope)&&authorized()&&links.some(l=>l.incomeId===incomeId&&l.documentId===root&&l.versionId===version&&l.revision===revision))
    const row=await register.read(scope,version)
    requireIt(row?.document_id===version)
    const descriptor=reference(scope,row)
    if(!objects.has(version)){
     const bytes=await storage.get(descriptor)
     approvedDocument(policy,version,bytes)
     objects.set(version,{digest:digest(bytes),generation:row.generation})
    }
    requireIt(objects.get(version).generation===row.generation)
    if(objects.size===versions.length)stage='CHECK_ASSIGNMENT'
    return objects.get(version).digest
   }
  }
  stage='CHECK_LINKS'
  const checked=await bridge({selection,host,bigquery:firstReview.bigquery,salesReader,bind,examine})(selection)
  requireIt(checked.status==='AWAITING_HUMAN'&&checked.version===inv.version&&objects.size===versions.length)
  stage='RELOAD'
  requireIt(authorized()&&linksHash(await getLinks())===linksHash(links))
  const roots=await register.lifecycle.list(scope)
  for(const l of links){
   const active=roots.filter(r=>r.root_id===l.documentId)
   requireIt(active.length===1&&!active[0].trashed&&active[0].document_id===l.versionId)
   const current=await register.read(scope,l.versionId)
   requireIt(current&&current.generation===objects.get(l.versionId)?.generation)
  }
  for(const [key,raw] of incomeRows)requireIt(JSON.stringify(await readIncome(key))===raw)
  requireIt(JSON.stringify(await salesReader.selected(scope,id))===JSON.stringify(s)&&
    await readDecisionState(decisionSource,scope)==='EMPTY'&&authorized())
  requireIt(linksHash(await getLinks())===linksHash(links))
  const { projectDossier } = require('./financeDossierView')
  return { ...projectDossier({ sale:s, payments, links, verified:objects }), status:'TO_REVIEW' }
 }catch{return stop()}
}
module.exports={readDossier}
