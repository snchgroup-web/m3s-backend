'use strict';

// Read-only preparation of a single, already known Finance receipt. No sale
// selection, mutation or automatic matching. Never infer a sale from an amount.
const { incomeSourceAmountSelect } = require('./financeIncomeStorage');
const { normalizeIncomeAmounts } = require('./financeIncomeAmounts');
const { nonSocialIncomePredicate } = require('./financeDataScope');
const { HASH, fail } = require('./gedPrivatePolicy');

const validSource = /^[a-z][a-z0-9-]{4,61}[a-z0-9]\.[a-zA-Z0-9_]+\.[a-zA-Z0-9_]+$/;
const validId = s => typeof s === 'string' && /^[a-z0-9][a-z0-9._:-]{0,127}$/i.test(s) &&
  !/(^|[._:-])(SIM|DEMO|TEST|FIXTURE|SANDBOX)([._:-]|$)/i.test(s);
const outcome = status => ({ readOnly: true, canConfirm: false, status });

// One resolved source, identical SQL for the schema probe and a later explicit
// read. Count before filtering. Never substitute legacy or converted amounts.
function incomeReader({ source, location, amountsReady, bigquery }) {
  if (amountsReady !== true || typeof source !== 'string' || !validSource.test(source) || !location)
    fail('GED_UNAVAILABLE');
  const query = 'SELECT id, amount_contract_version, source_amounts FROM (' +
    'SELECT ID_RECETTE AS id, NATURE_RECETTE, COUNT(*) OVER () AS match_count, ' +
    incomeSourceAmountSelect + ' FROM `' + source + '` WHERE ID_RECETTE=@id) ' +
    'WHERE match_count=1 AND amount_contract_version=2 AND ' +
    nonSocialIncomePredicate('NATURE_RECETTE') + ' LIMIT 2';
  return {
    source,
    async probe() {
      // BigQuery validates a dry run without executing it or creating a job.
      await bigquery.createQueryJob({ query, location, dryRun: true, params: { id: '' } });
    },
    async read(id) {
      if (!validId(id)) fail('GED_INVALID_COMMAND');
      const [rows] = await bigquery.query({ query, location, params: { id } });
      if (!Array.isArray(rows) || rows.length !== 1 || rows[0].id !== id ||
          rows[0].amount_contract_version !== 2 || !rows[0].source_amounts) return null;
      try { return normalizeIncomeAmounts(rows[0].source_amounts); }
      catch { return null; }
    }
  };
}

// Only the current scope's attached versions are eligible. Return no other
// receipt's identity, no references, no amounts and no details about collisions.
async function checkIncomeEvidence({ id, reader, register, scope, documents }) {
  const amount = await reader.read(id);
  if (!amount || !Number.isFinite(amount.total_received) || amount.total_received <= 0)
    return outcome('CHECK_INCOME');
  if (amount.original_currency !== 'XOF') return outcome('CHECK_CURRENCY');
  const docs = documents;
  if (!Array.isArray(docs) || docs.length !== 2 ||
      !['invoice', 'payment_receipt'].every(role => docs.some(d => d.documentRole === role)) ||
      docs.some(d => d.category !== 'finance' || !HASH.test(d.id) || !HASH.test(d.rootId) ||
        !Number.isSafeInteger(d.linkRevision) || d.linkRevision < 1 ||
        typeof d.externalReference !== 'string' || !d.externalReference.trim()) ||
      docs[0].rootId === docs[1].rootId || docs[0].id === docs[1].id ||
      docs[0].externalReference === docs[1].externalReference) return outcome('CHECK_DOCUMENTS');
  const links = await register.incomeCandidates(scope, reader.source,
    docs.map(d => d.externalReference), docs.map(d => d.id));
  if (links.length !== 2 || !docs.every(d => links.some(l => l.incomeId === id &&
      l.versionId === d.id && l.documentId === d.rootId && l.revision === d.linkRevision &&
      l.documentRole === d.documentRole && l.externalReference === d.externalReference)))
    return outcome('CHECK_DOCUMENTS');
  return outcome('LINKS_PRESENT');
}

// No business rows, no account identifiers, no RLS override. Distinguish
// missing tables from tables that exist but are not readable by this role.
async function inspectRegisters(pool) {
  const { rows } = await pool.query(`
    WITH wanted(kind, ns, name) AS (VALUES
      ('ged','ged_private','income_document_links'),
      ('sales','crm_private','accepted_sales'),
      ('invoices','finance_private','issued_invoices'))
    SELECT w.kind, CASE WHEN c.oid IS NULL THEN 'missing'
      WHEN NOT has_schema_privilege(current_user,n.oid,'USAGE')
        OR NOT has_table_privilege(current_user,c.oid,'SELECT') THEN 'unavailable'
      WHEN NOT (c.relrowsecurity AND c.relforcerowsecurity) THEN 'unverified'
      ELSE 'readable' END AS state
    FROM wanted w LEFT JOIN pg_catalog.pg_namespace n ON n.nspname=w.ns
    LEFT JOIN pg_catalog.pg_class c ON c.relnamespace=n.oid AND c.relname=w.name AND c.relkind IN ('r','p')`);
  const states = Object.fromEntries(rows.map(row => [row.kind, row.state]));
  if (states.ged !== 'readable' || !states.sales || !states.invoices) fail('GED_UNAVAILABLE');
  return states;
}

module.exports = { incomeReader, checkIncomeEvidence, inspectRegisters };
