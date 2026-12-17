'use strict';

// Préparation privée CB-2. Le serveur fournit les lecteurs et le dossier désigné.
// Aucun appel réseau, réglage d'environnement, route ou moyen de signer ici.
const {createHash} = require('node:crypto');
const initial = '3898ceffb7f187464d7023ad2421dfe4704363ca0f3f9f51a358d7c481f6c27c';
const mode = Object.freeze({ readOnly:true, canConfirm:false, productionEnabled:false });
const closed = status => Object.freeze({ ...mode, status });
const validRef = id => typeof id === 'string' && /^[a-z0-9][a-z0-9._:-]{0,127}$/i.test(id) &&
  !/(^|[._:-])(sim|test|demo|sandbox|fixture)([._:-]|$)/i.test(id);
const dateOnly = s => typeof s === 'string' && /^\d{4}-\d\d-\d\d$/.test(s) &&
  Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0,10) === s;
const hash = s => createHash('sha256').update(s).digest('hex');
const scoped = (s,t) => [s?.tenant,s?.owner].every(x=>typeof x==='string' && /^[0-9a-f]{64}$/.test(x)) &&
  s.tenant === t?.tenant && s.owner === t?.owner;

// Aucune sélection par défaut. La sélection vient de la configuration interne,
// jamais des paramètres d'une requête. Toute erreur rend la comparaison indisponible.
async function examine(host, selection = null) {
  if (!selection) return closed('AUCUNE_VENTE_DESIGNEE');
  try {
    const {scope, saleId} = selection;
    if (!validRef(saleId) || selection.environment !== 'production') return closed('HORS_PERIMETRE');
    const auth = await host.authorizeRead(saleId);
    if (!scoped(scope,auth?.scope) || auth.saleId !== saleId || auth.allowed !== true ||
        auth.environment !== 'production') return closed('ACCES_NON_ETABLI');
    const excluded = new Set(host.previousIncomeIds);
    if (excluded.size !== 88 || hash([...excluded].sort().join('\n')) !== initial)
      return closed('PERIMETRE_NON_VERIFIE');
    // Réutilise linkedSales du serveur. Les adaptateurs doivent fournir des
    // enregistrements complets pour cette vente et les contrôles inter-dossiers.
    const {source, register} = host;
    let billing;
    const view = host.linkedSales({scope, source, register,
      authorize: host.authorizeRead,
      readCommercial: s=>host.readCommercial(s,saleId),
      readBilling: async (s,id)=>{ billing=await host.readBilling(s,id); return billing; }});
    const crm = await view.read(scope);
    const sale = crm.sales.find(x=>x.id===saleId);
    if (crm.sales.length!==1 || !sale || !validRef(sale.customerId) || sale.status!=='accepted')
      return closed('VENTE_NON_ISOLEE');
    if (sale.currency!=='XOF') return closed('DEVISE_A_EXAMINER');
    const verified = new Map();
    const result = await view.review(crm,saleId,async id=>{
      if (!validRef(id) || excluded.has(id.toUpperCase())) return null;
      const row = await host.resolveIncome(scope,id);
      if (row?.id!==id || row.source!==source || !Array.isArray(row.documents)) return null;
      verified.set(id,row.documents);
      return row;
    });
    if (result.status!=='TO_REVIEW' || result.readOnly!==true || result.amounts?.balance!==0)
      return closed(result.status==='TO_REVIEW'?'CONTROLE_INCOMPLET':result.status);
    if (!validRef(result.invoiceRef) || result.saleId!==saleId ||
        result.entries.length!==verified.size || verified.size===0) return closed('DOSSIER_INCOMPLET');
    for (const line of result.entries) {
      const movement=billing.movements.find(m=>m.receiptVersion===line.receiptVersion);
      if (!validRef(line.reference) || !dateOnly(movement?.paidOn))
        return closed('REFERENCE_OU_DATE_A_JUSTIFIER');
      // Le lecteur GED relit le contenu du fichier autorisé et calcule son empreinte.
      for (const doc of verified.get(line.id)) {
        if (await host.readProofDigest(scope,line.id,doc.rootId,doc.id,doc.linkRevision)!==doc.id)
          return closed('PIECE_A_VERIFIER');
      }
    }
    // Le lecteur vérifie l'absence d'affectation préexistante ou de décision
    // concurrente et que les versions relues sont toujours courantes.
    if (await host.unassignedAndCurrent(scope,result,verified)!==true) return closed('AFFECTATION_A_VERIFIER');
    return Object.freeze({...mode,status:'AWAITING_REVIEW',amounts:Object.freeze({...result.amounts})});
  } catch { return closed('LECTURE_INDISPONIBLE'); }
}
module.exports = Object.freeze({examine, mode});
