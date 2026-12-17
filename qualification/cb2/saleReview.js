'use strict';

const { normalizeIncomeAmounts } = require('../../financeIncomeAmounts');

// Offline qualification only. The adapter supplies one accepted sale, its issued
// invoice and ALL allocations from a single authorized scope. No production route.
// One XOF wallet per operator, one full gross receipt per income, no credits.
const id = x => typeof x === 'string' && x.trim() === x && x.length > 0 && x.length <= 128;
const version = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
const hold = status => ({ readOnly: true, status, amounts: null });

function matches(docs, role, reference, versionId) {
  const linked = docs.filter(d => d?.documentRole === role);
  return linked.length === 1 && linked[0].category === 'finance' &&
    linked[0].externalReference === reference && linked[0].id === versionId;
}

async function reviewSale({ sale, invoice, allocations, complete }, readIncome) {
  if (complete !== true || !Array.isArray(allocations) || !allocations.length) return hold('INCOMPLETE');
  if (!id(sale?.id) || !id(sale.customerId) || sale.status !== 'accepted' ||
      sale.currency !== 'XOF' || !Number.isSafeInteger(sale.price) || sale.price <= 0 ||
      !id(invoice?.reference) || !version(invoice.versionId) || invoice.status !== 'issued' ||
      invoice.saleId !== sale.id || invoice.customerId !== sale.customerId ||
      invoice.currency !== sale.currency || invoice.total !== sale.price) return hold('CHECK_SALE');

  const movements = new Map();
  const incomes = new Set();
  const receipts = new Set();
  let gross = 0, fees = 0;
  for (const line of allocations) {
    const { incomeId, operateur, ref, montant, frais, receiptVersion } = line || {};
    if (!id(incomeId) || !id(operateur) || !id(ref) || operateur.includes('/') || ref.includes('/') ||
        line.vente !== sale.id || !['Acompte', 'Solde', 'Complément', 'Paiement'].includes(line.type) ||
        !Number.isSafeInteger(montant) || montant <= 0 ||
        !Number.isSafeInteger(frais) || frais < 0 || frais >= montant ||
        !version(receiptVersion) || receiptVersion === invoice.versionId) return hold('CHECK_ALLOCATION');

    // Same short reference across two operators is allowed. A replay must be identical.
    const key = operateur + '/' + ref;
    const fingerprint = JSON.stringify([incomeId, line.type, montant, frais, receiptVersion]);
    if (movements.has(key)) {
      if (movements.get(key) !== fingerprint) return hold('CONFLICT');
      continue;
    }
    if (incomes.has(incomeId) || receipts.has(receiptVersion)) return hold('CONFLICT');
    movements.set(key, fingerprint);
    incomes.add(incomeId);
    receipts.add(receiptVersion);
    gross += montant;
    fees += frais;
    if (!Number.isSafeInteger(gross)) return hold('CHECK_AMOUNT');

    // Re-read the scoped financial row and pinned GED links on each review.
    // Access errors must propagate. Never turn a failed lookup into a zero.
    const income = await readIncome(incomeId);
    if (income?.id !== incomeId || income.saleId !== sale.id || income.customerId !== sale.customerId ||
        income.amount_contract_version !== 2 || income.basis !== 'gross') return hold('CHECK_INCOME');
    let amounts;
    try { amounts = normalizeIncomeAmounts(income.source_amounts); }
    catch { return hold('CHECK_AMOUNT'); }
    if (amounts.original_currency !== sale.currency || amounts.total_received !== montant) return hold('CHECK_AMOUNT');

    const docs = income.documents;
    // Additional evidence (including a credit note) requires separate review.
    if (!Array.isArray(docs) || docs.length !== 2 ||
        !matches(docs, 'invoice', invoice.reference, invoice.versionId) ||
        !matches(docs, 'payment_receipt', key, receiptVersion)) return hold('CHECK_DOCUMENTS');
  }

  const balance = sale.price - gross;
  return {
    readOnly: true, status: balance === 0 ? 'TO_REVIEW' : balance > 0 ? 'PARTIAL' : 'OVERPAYMENT',
    payments: incomes.size, duplicates: allocations.length - incomes.size,
    amounts: { currency: sale.currency, price: sale.price, gross, fees, net: gross - fees, balance }
  };
}

module.exports = { reviewSale };
