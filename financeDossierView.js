'use strict';

// Project only the fields needed after the host has authenticated the reader,
// checked the scoped records and verified the current bytes of each GED document.
function projectDossier({ sale, payments, links, verified }) {
  const check = ok => { if (!ok) throw Error('INCOMPLETE_DOSSIER'); };
  const currency = sale.currency, invoice = sale.invoice;
  const ids = new Set(), refs = new Set(), receipts = new Set(), roots = new Set();
  const reserve = (set, key) => {
    check(typeof key === 'string' && key.trim() && key.trim() === key && !set.has(key.toUpperCase()));
    set.add(key.toUpperCase());
  };
  check(currency === 'XOF' && Number.isSafeInteger(sale.price) && sale.price > 0);
  check(invoice?.reference && verified.has(invoice.version) && payments.length >= 1 && payments.length <= 100);
  check(links.length === 2 * payments.length && verified.size === 1 + payments.length);
  let gross = 0, fees = 0, invoiceRoot;
  const entries = payments.map(p => {
    check(p.currency === currency && p.basis === 'gross');
    check(Number.isSafeInteger(p.gross) && p.gross > 0 && Number.isSafeInteger(p.fees) &&
      p.fees >= 0 && p.fees < p.gross);
    check(typeof p.paidOn === 'string' && /^\d{4}-\d\d-\d\d$/.test(p.paidOn) &&
      new Date(p.paidOn).toISOString().slice(0, 10) === p.paidOn);
    reserve(ids, p.incomeId);
    const ref = p.operator + '/' + p.reference;
    reserve(refs, ref);
    reserve(receipts, p.receiptVersion);
    check(verified.has(p.receiptVersion) && p.receiptVersion !== invoice.version);
    const matched = links.filter(x => x.incomeId === p.incomeId);
    const bill = matched.find(x => x.documentRole === 'invoice');
    const receipt = matched.find(x => x.documentRole === 'payment_receipt');
    check(matched.length === 2 && bill?.versionId === invoice.version && bill.externalReference === invoice.reference);
    check(receipt?.versionId === p.receiptVersion && receipt.externalReference === ref);
    if (!invoiceRoot) {
      invoiceRoot = bill.documentId;
      reserve(roots, invoiceRoot);
    }
    check(invoiceRoot === bill.documentId);
    reserve(roots, receipt.documentId);
    gross += p.gross;
    fees += p.fees;
    return { incomeId: p.incomeId, operator: p.operator, reference: p.reference, paidOn: p.paidOn, gross: p.gross, fees: p.fees };
  });
  check(gross === sale.price && Number.isSafeInteger(gross) && Number.isSafeInteger(fees));
  return { readOnly: true, canConfirm: false, saleId: sale.id, customer: sale.customerId,
    acceptance: sale.acceptanceRef, invoice: invoice.reference, currency, gross, fees, net: gross - fees,
    balance: sale.price - gross, documents: verified.size, payments: entries };
}
module.exports = { projectDossier };
