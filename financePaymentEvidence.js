'use strict';
const { normalizeExpenseAmounts } = require('./financeExpenseAmounts');

// Read only the existing expense and its authorized GED links. Never read a wallet or create a payment.
function paymentEvidence(expense, documents) {
  const seen = new Set();
  const references = new Map();
  let conflict = false;
  for (const doc of documents) {
    if (doc.category !== 'finance' || !['payment_receipt', 'transfer_receipt'].includes(doc.documentRole)) continue;
    if (!/^[a-f0-9]{64}$/.test(doc.id)) throw Error('INVALID_DOCUMENT');
    if (seen.has(doc.id)) continue;
    seen.add(doc.id);
    if (!doc.externalReference) continue;
    const key = doc.externalReference.trim().toUpperCase();
    if (references.has(key)) conflict = true;
    references.set(key, doc.id);
  }
  let amounts = null;
  if (expense.amount_contract_version === 2 && expense.source_amounts) {
    try {
      const row = normalizeExpenseAmounts(expense.source_amounts);
      amounts = { currency: row.original_currency, total: row.total_paid, principal: row.principal, fees: row.fees,
        recipientCurrency: row.recipient_currency, recipient: row.recipient_amount };
    } catch { /* Preserve document access. Never reconstruct missing or conflicting amounts. */ }
  }
  return { expenseId: expense.id, status: !seen.size ? 'NO_RECEIPT' : conflict ? 'REFERENCE_CONFLICT' :
    !amounts ? 'CHECK_AMOUNT' : 'TO_REVIEW', receipts: seen.size, amounts, readOnly: true };
}
module.exports = { paymentEvidence };
