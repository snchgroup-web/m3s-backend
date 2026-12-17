'use strict';

// Read-only adapter for the isolated sales trial. All three sources are injected
// by the host. There is no route, credential, fallback table or production flag.
const { saleBridge } = require('./saleBridge');
const { incomeSourceAmountSelect } = require('../../financeIncomeStorage');
const { nonSocialIncomePredicate } = require('../../financeDataScope');
const { HASH, fail } = require('../../gedPrivatePolicy');

const hold = status => ({ status, amounts: null, entries: [], readOnly: true });
const valid = text => typeof text === 'string' && text.trim() === text && text.length > 0 && text.length <= 128;
const unique = list => new Set(list).size === list.length;
const sourceKey = /^[a-z][a-z0-9-]{4,61}[a-z0-9]\.[a-zA-Z0-9_]+\.[a-zA-Z0-9_]+$/;
function requireScope(expected, actual) {
  if (!HASH.test(expected?.tenant) || !HASH.test(expected?.owner) ||
      actual?.tenant !== expected.tenant || actual?.owner !== expected.owner) fail('GED_ACCESS_DENIED');
}

// Source is resolved by M3S Finances at startup. Use the versioned original
// amount only. Suppress duplicate IDs before testing category or version.
function reviewIncomeReader({ bigquery, source, location, scope, amountsReady }) {
  if (typeof source !== 'string' || !sourceKey.test(source) || !location || amountsReady !== true ||
      typeof bigquery?.query !== 'function') fail('GED_UNAVAILABLE');
  const query = 'SELECT id, amount_contract_version, source_amounts FROM ('
    + 'SELECT ID_RECETTE AS id, NATURE_RECETTE, COUNT(*) OVER () AS match_count, '
    + incomeSourceAmountSelect + ' FROM `' + source + '` WHERE ID_RECETTE=@id) '
    + 'WHERE match_count=1 AND amount_contract_version=2 AND '
    + nonSocialIncomePredicate('NATURE_RECETTE') + ' LIMIT 2';
  return async (id, context) => {
    requireScope(scope, context?.scope);
    if (context?.review !== true || !valid(id)) fail('GED_INVALID_COMMAND');
    const [rows] = await bigquery.query({ query, location, params: { id } });
    if (!Array.isArray(rows) || rows.length !== 1 || rows[0].id !== id ||
        rows[0].amount_contract_version !== 2 || !rows[0].source_amounts) return null;
    return { source, id, amount_contract_version: 2, source_amounts: rows[0].source_amounts };
  };
}

// The CRM supplies accepted orders. Finance supplies an issued bill with a
// complete, independent list of gross operator receipts. Neither knows the
// income IDs. Only the current GED associations may establish those IDs.
function linkedSales({ authorize, scope, source, register, readCommercial, readBilling }) {
  if (typeof source !== 'string' || !sourceKey.test(source) || typeof register?.incomeCandidates !== 'function' ||
      ![authorize, readCommercial, readBilling].every(fn => typeof fn === 'function')) fail('GED_UNAVAILABLE');
  async function read(requestScope) {
    requireScope(scope, requestScope);
    const crm = await readCommercial(requestScope);
    requireScope(requestScope, crm?.scope);
    if (crm.complete !== true || !Array.isArray(crm.customers) || !Array.isArray(crm.sales)) fail('GED_UNAVAILABLE');
    return { customers: crm.customers, sales: crm.sales, incomeSource: source,
      invoices: [], links: [], complete: true };
  }
  async function review(snapshot, saleId, resolve) {
    const accepted = await saleBridge(snapshot);
    if (saleId === undefined) return accepted;
    const sale = accepted.sales.find(x => x.id === saleId);
    if (!sale) fail('GED_NOT_FOUND');
    const finance = await readBilling(scope, sale.id);
    requireScope(scope, finance?.scope);
    if (finance.complete !== true || !Array.isArray(finance.invoices) || !Array.isArray(finance.movements)) {
      return hold('INCOMPLETE');
    }
    const bills = finance.invoices.filter(b => b.saleId === saleId);
    if (bills.length !== 1) return hold('CHECK_SALE');
    const bill = bills[0];
    if (!valid(bill.reference) || bill.status !== 'issued' || bill.customerId !== sale.customerId ||
        !HASH.test(bill.versionId) || finance.invoices.some(b => b !== bill &&
          (b.reference === bill.reference || b.versionId === bill.versionId))) return hold('CHECK_SALE');
    const payments = finance.movements.filter(p => p.invoiceRef === bill.reference || p.saleId === saleId);
    if (!payments.length || payments.length > 100 || payments.length !== bill.linkCount) return hold('INCOMPLETE');
    if (payments.some(p => p.saleId !== saleId || p.invoiceRef !== bill.reference || p.basis !== 'gross' ||
      p.currency !== bill.currency || !HASH.test(p.receiptVersion) || !valid(p.operateur) || !valid(p.ref) ||
      p.operateur.includes('/') || p.ref.includes('/') || p.operateur.length + p.ref.length > 139)) {
      return hold('CHECK_ALLOCATION');
    }
    const key = p => p.operateur + '/' + p.ref;
    const refs = [bill.reference, ...payments.map(key)];
    const versions = [bill.versionId, ...payments.map(p => p.receiptVersion)];
    if (!unique(refs) || !unique(versions) || finance.movements.some(p => p.saleId !== saleId &&
        (versions.includes(p.receiptVersion) || refs.includes(key(p))))) return hold('CONFLICT');
    const active = await register.incomeCandidates(scope, source, refs, versions);
    const groups = new Map();
    for (const link of active) {
      if (!groups.has(link.incomeId)) groups.set(link.incomeId, []);
      groups.get(link.incomeId).push(link);
    }
    if (groups.size < payments.length) return hold('INCOMPLETE');
    if (groups.size > payments.length) return hold('CONFLICT');
    const links = [];
    for (const [incomeId, docs] of groups) {
      const invoice = docs.find(x => x.documentRole === 'invoice');
      const receipt = docs.find(x => x.documentRole === 'payment_receipt');
      if (docs.length !== 2 || !invoice || !receipt || invoice.externalReference !== bill.reference ||
          invoice.versionId !== bill.versionId) return hold('CHECK_DOCUMENTS');
      const movement = payments.find(p => key(p) === receipt.externalReference && p.receiptVersion === receipt.versionId);
      if (!movement) return hold('CHECK_DOCUMENTS');
      links.push({ saleId, invoiceRef: bill.reference, incomeId, movement });
    }
    if (!unique(links.map(x => x.movement.receiptVersion))) return hold('CONFLICT');
    const result = await saleBridge({ ...snapshot, invoices: finance.invoices, links }, saleId, async id => {
      // The callback rechecks permissions and resolves the actual GED versions.
      const row = await resolve(id);
      if (!row || row.id !== id || row.source !== source || !Array.isArray(row.documents)) return null;
      const pinned = groups.get(id);
      if (!pinned.every(p => row.documents.some(d => d.rootId === p.documentId && d.id === p.versionId &&
        d.linkRevision === p.revision && d.externalReference === p.externalReference &&
        d.documentRole === p.documentRole))) return null;
      return { ...row, customerId: sale.customerId, saleId, invoiceRef: bill.reference, basis: 'gross' };
    });
    if (result.amounts) {
      const after = await register.incomeCandidates(scope, source, refs, versions);
      if (JSON.stringify(active) !== JSON.stringify(after)) return hold('CONFLICT');
    }
    return result;
  }
  return { authorize, read, review };
}

module.exports = { linkedSales, reviewIncomeReader };
