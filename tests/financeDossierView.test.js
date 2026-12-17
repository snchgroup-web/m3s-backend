'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { projectDossier } = require('../financeDossierView');
const setup = () => {
  const sale = { id:'V1', customerId:'C1', acceptanceRef:'A1', price:900, currency:'XOF',
    invoice:{ reference:'F1', version:'invoice' } };
  const verified = new Set(['invoice','r1','r2']);
  const payments = [1,2].map(n => ({ incomeId:'I'+n, operator:'Channel', reference:'P'+n,
    paidOn:'2026-01-01', gross:300*n, fees:n===1?0:6, receiptVersion:'r'+n, currency:'XOF', basis:'gross' }));
  const links = payments.flatMap(p => [
    { incomeId:p.incomeId, documentId:'f', documentRole:'invoice', versionId:'invoice', externalReference:'F1' },
    { incomeId:p.incomeId, documentId:p.incomeId, documentRole:'payment_receipt',
      versionId:p.receiptVersion, externalReference:'Channel/'+p.reference }
  ]);
  return { sale, verified, payments, links };
};
test('a shared invoice appears once across two gross payments and cannot be confirmed', () => {
  const x = setup(), d = projectDossier(x);
  assert.deepEqual([d.documents,d.gross,d.fees,d.net,d.balance,d.canConfirm,d.readOnly],[3,900,6,894,0,false,true]);
  assert.deepEqual(d,projectDossier(x));
});
test('unverified, incomplete or duplicate sources cannot produce a projection', () => {
  for (const mutate of [x=>x.verified.delete('r1'), x=>x.links.push(x.links[0]), x=>x.payments[0].fees=null,
    x=>x.payments[0].reference='P2', x=>x.links[0].documentId='other', x=>x.payments[0].paidOn='2026-02-30',
    x=>x.sale.price++, x=>x.payments[1].incomeId='I1', x=>x.payments[1].receiptVersion='r1']) {
    const x=setup(); mutate(x); assert.throws(()=>projectDossier(x));
  }
});
