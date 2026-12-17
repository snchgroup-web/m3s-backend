'use strict';

const { digest, HASH, fail } = require('./gedPrivatePolicy');
const tables = {
  vente: 'scope_hash sale_id customer_id acceptance_ref accepted_at currency price',
  facture: 'scope_hash invoice_ref sale_id customer_id issued_at currency total ged_version'
};
const required = ok => { if (!ok) fail('GED_UNAVAILABLE'); };
const consistent = ok => { if (!ok) fail('CB2_REVIEW_REQUIRED'); };
const ref = s => typeof s === 'string' && /^[a-z0-9][a-z0-9._:-]{0,127}$/i.test(s) &&
  !/(^|[._:-])(SIM|DEMO|TEST|FIXTURE|SANDBOX)([._:-]|$)/i.test(s);
const instant = s => typeof s === 'string' && Number.isFinite(Date.parse(s)) &&
  new Date(s).toISOString() === s;
// CRM also provides a calendar date for invoices. Preserve its precision.
// Compare those dates on the Dakar calendar, which shares UTC dates.
const day = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) &&
  Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
const amount = s => typeof s === 'string' && /^[1-9][0-9]*$/.test(s) && Number.isSafeInteger(Number(s));
function reserve(keys, key) {
  consistent(!keys.has(key));
  keys.add(key);
}

// Match by scoped identifiers only. An unbilled sale is valid. Do not infer
// settlement, an amount received or the existence of a file from these facts.
function pair(rows, scopeHash, selected) {
  const sales = new Map(), invoices = new Map();
  const acceptances = new Set(), numbers = new Set(), versions = new Set();
  for (const r of rows) {
    required(r.scope_hash === scopeHash);
    consistent(ref(r.sale_id) && ref(r.customer_id) && ref(r.reference) &&
      r.currency === 'XOF' && amount(r.value_text) &&
      (instant(r.event_time) || (r.kind === 'facture' && day(r.event_time))));
    if (r.kind === 'vente') {
      reserve(acceptances, r.reference);
      consistent(!sales.has(r.sale_id));
      sales.set(r.sale_id, r);
    } else {
      consistent(r.kind === 'facture' && typeof r.ged_version === 'string' && HASH.test(r.ged_version));
      reserve(numbers, r.reference);
      reserve(versions, r.ged_version);
      consistent(!invoices.has(r.sale_id));
      invoices.set(r.sale_id, r);
    }
  }
  consistent(sales.size <= 100);
  for (const [id, bill] of invoices) {
    const sale = sales.get(id);
    consistent(sale && sale.customer_id === bill.customer_id &&
      sale.value_text === bill.value_text &&
      bill.event_time >= (day(bill.event_time) ? sale.event_time.slice(0, 10) : sale.event_time));
  }
  return [...sales.values()].sort((a,b) => b.event_time.localeCompare(a.event_time) ||
    a.sale_id.localeCompare(b.sale_id)).map(sale => {
    const bill = invoices.get(sale.sale_id);
    const detail = selected === sale.sale_id;
    return { ...(detail ? { customerId: sale.customer_id, acceptanceRef: sale.reference } : {}),
      id: sale.sale_id, acceptedAt: sale.event_time, currency: sale.currency,
      price: Number(sale.value_text), invoice: bill ? { reference: bill.reference, issuedAt: bill.event_time,
        ...(detail ? { version: bill.ged_version } : {}) } : null };
  });
}

function salesReader({ bigquery, projectId, datasetId }) {
  // Explicit target, never fall back to a trial table or to sample data.
  required(projectId === 'mon-projet-data-2sg' && datasetId === 'm3s_2sg');
  const db = bigquery.dataset(datasetId);
  const name = k => 'cb2_registres_v1_' + k;
  const table = k => '`' + projectId + '.' + datasetId + '.' + name(k) + '`';
  async function metadata() {
    return Promise.all(Object.entries(tables).map(async ([key, spec]) => {
      const [m] = await db.table(name(key)).getMetadata();
      const fields = spec.split(' ');
      required(m.type === 'TABLE' && m.location === 'US' && m.tableReference?.projectId === projectId &&
        m.tableReference.datasetId === datasetId && m.tableReference.tableId === name(key) &&
        m.labels?.usage === 'cb2_registres_v1' && m.labels.environment === 'production' &&
        m.labels.module === (key === 'vente' ? 'crm' : 'finances') &&
        !m.expirationTime && !m.timePartitioning && !m.rangePartitioning && !m.streamingBuffer &&
        m.etag && m.schema?.fields?.length === fields.length && m.schema.fields.every((f,i) =>
          f.name === fields[i] && f.type === 'STRING' && f.mode === 'REQUIRED'));
      return m.etag;
    }));
  }
  // One snapshot. Never join on price or silently drop a duplicated invoice.
  const query = `SELECT 'vente' AS kind, scope_hash, sale_id, customer_id, acceptance_ref AS reference,
      accepted_at AS event_time, currency, price AS value_text, CAST(NULL AS STRING) AS ged_version
    FROM ${table('vente')} WHERE scope_hash=@scope
    UNION ALL
    SELECT 'facture', scope_hash, sale_id, customer_id, invoice_ref, issued_at, currency, total, ged_version
    FROM ${table('facture')} WHERE scope_hash=@scope
    LIMIT 201`;
  const options = scope => ({ query, params: { scope }, location: 'US', useLegacySql: false,
    useQueryCache: false, maximumBytesBilled: '30000000' });
  async function load(scope, selected) {
    if (!HASH.test(scope?.tenant) || !HASH.test(scope?.owner)) fail('GED_ACCESS_DENIED');
    const scopeHash = digest(JSON.stringify([scope.tenant, scope.owner]));
    const before = await metadata();
    const [rows] = await bigquery.query(options(scopeHash));
    required(Array.isArray(rows) && rows.length <= 200);
    const after = await metadata();
    required(before.every((etag,i)=>etag === after[i]));
    return pair(rows,scopeHash,selected);
  }
  return {
    async probe() {
      await metadata();
      await bigquery.createQueryJob({ ...options(''), dryRun: true });
    },
    read: scope => load(scope),
    async selected(scope, id) {
      if (!ref(id)) fail('GED_INVALID_COMMAND');
      const matches = (await load(scope, id)).filter(s => s.id.toUpperCase() === id.toUpperCase());
      return matches.length === 1 && matches[0].id === id ? matches[0] : null;
    }
  };
}

module.exports = { salesReader };
