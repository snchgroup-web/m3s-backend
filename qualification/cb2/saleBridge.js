'use strict';

const { reviewSale } = require('./saleReview');
const { fail } = require('../../gedPrivatePolicy');
const ref = x => typeof x === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(x);
const wait = status => ({ status, amounts: null, entries: [], readOnly: true });
const one = (rows, test) => {
  const matches = rows.filter(test);
  return matches.length === 1 ? matches[0] : null;
};

// Qualification only. The scoped reader supplies a complete snapshot of the
// customer's accepted sales, issued invoices and links, never request-body data.
// No second sales ledger. One income is allocated to one invoice in this trial.
async function saleBridge(snapshot, saleId, readIncome) {
  const { customers, sales, invoices, links, incomeSource } = snapshot || {};
  if (snapshot?.complete !== true || ![customers, sales, invoices, links].every(Array.isArray) ||
      !incomeSource || sales.length > 100) fail('GED_UNAVAILABLE');
  const accepted = sales.filter(s => s.status === 'accepted');
  if (accepted.some(s => !ref(s.id) || !ref(s.customerId) ||
      !one(customers, c => c.id === s.customerId) || !one(sales, row => s.id === row.id))) fail('GED_UNAVAILABLE');
  if (saleId === undefined) return { sales: accepted.map(({ id, customerId }) => ({ id, customerId })) };
  const sale = accepted.find(s => s.id === saleId);
  if (!sale) fail('GED_NOT_FOUND');
  const bill = one(invoices, b => b.saleId === sale.id);
  if (!bill || !ref(bill.reference) || !one(invoices, b => b.reference === bill.reference) ||
      bill.customerId !== sale.customerId || bill.status !== 'issued' ||
      bill.currency !== sale.currency || bill.total !== sale.price) return wait('CHECK_SALE');

  const rows = links.filter(row => row.saleId === sale.id || row.invoiceRef === bill.reference);
  if (!rows.length || rows.length > 100 || bill.linkCount !== rows.length) return wait('INCOMPLETE');
  const allocations = [];
  const incomes = new Map();
  for (const row of rows) {
    if (row.saleId !== sale.id || row.invoiceRef !== bill.reference || !ref(row.incomeId) ||
        links.some(other => other.incomeId === row.incomeId && other.saleId !== sale.id)) return wait('CONFLICT');
    if (!incomes.has(row.incomeId)) incomes.set(row.incomeId, await readIncome(row.incomeId));
    const income = incomes.get(row.incomeId);
    if (income?.source !== incomeSource || income.id !== row.incomeId || income.invoiceRef !== bill.reference ||
        income.saleId !== sale.id || income.customerId !== sale.customerId) return wait('CHECK_INCOME');
    // Operator evidence is independent of the Finance gross amount. The GED
    // receipt must match its reference AND the version pinned by the source.
    const op = row.movement;
    if (!op) return wait('CHECK_ALLOCATION');
    allocations.push({ vente: sale.id, incomeId: income.id, receiptVersion: op.receiptVersion,
      operateur: op.operateur, ref: op.ref, type: op.type, montant: op.montant, frais: op.frais });
  }
  const review = await reviewSale({ sale, invoice: bill, allocations, complete: true }, id => incomes.get(id));
  if (!review.amounts) return wait(review.status);
  const entries = Array.from(incomes.keys(), id => {
    const line = allocations.find(r => r.incomeId === id);
    return { id, operator: line.operateur, reference: line.ref, gross: line.montant, fees: line.frais,
      receiptVersion: line.receiptVersion };
  });
  return { ...review, saleId, customerId: sale.customerId, invoiceRef: bill.reference,
    invoiceVersion: bill.versionId, entries };
}
module.exports = { saleBridge };
