'use strict';

const { digest, HASH, fail } = require('./gedPrivatePolicy');
const fields = ['scope_hash', 'sale_id', 'source_hash', 'event_json'];
const name = 'cb2_registres_v1_revue';
const required = ok => { if (!ok) fail('GED_UNAVAILABLE'); };

// First production review. Only inspect the scoped control and the presence
// of other rows. Never infer a payment/approval from a row or return its payload.
function decisionReader({ bigquery, projectId, datasetId }) {
  required(projectId === 'mon-projet-data-2sg' && datasetId === 'm3s_2sg');
  const table = bigquery.dataset(datasetId).table(name);
  async function version() {
    const [m] = await table.getMetadata();
    const ref = m.tableReference;
    required(ref?.projectId === projectId && ref.datasetId === datasetId && ref.tableId === name &&
      m.type === 'TABLE' && m.location === 'US' && m.etag &&
      !m.timePartitioning && !m.rangePartitioning && !m.expirationTime && !m.streamingBuffer &&
      !m.externalDataConfiguration && m.labels?.usage === 'cb2_revue_v1' &&
      m.labels.environment === 'production' && m.labels.module === 'finances' &&
      m.schema?.fields?.length === fields.length && m.schema.fields.every((f, i) =>
        f.name === fields[i] && f.mode === 'REQUIRED' && f.type === 'STRING'));
    return m.etag;
  }

  return {
    async read(scope) {
      if (![scope?.tenant, scope?.owner].every(v => typeof v === 'string' && HASH.test(v)))
        fail('GED_ACCESS_DENIED');
      const before = await version();
      const [rows] = await bigquery.query({
        query: `SELECT COUNTIF(sale_id = 'MUTEX') = 1 AS unique_control,
            COUNTIF(sale_id = 'MUTEX' AND source_hash = 'v1' AND event_json = 'initial') = 1 AS initial_control,
            COUNT(*) = 1 AS control_only
          FROM \`${projectId}.${datasetId}.${name}\` WHERE scope_hash = @scope`,
        params: { scope: digest(JSON.stringify([scope.tenant, scope.owner])) },
        location: 'US', useLegacySql: false, useQueryCache: false, maximumBytesBilled: '20000000'
      });
      required(before === await version() && rows?.length === 1 && rows[0].unique_control === true &&
        typeof rows[0].initial_control === 'boolean' && typeof rows[0].control_only === 'boolean');
      // Any activity (even just a changed lock) requires a separate review.
      return rows[0].initial_control && rows[0].control_only ? 'EMPTY' : 'REVIEW_REQUIRED';
    }
  };
}

// A broken register must never look empty or prevent read-only access to sales.
async function readDecisionState(source, scope) {
  try {
    const state = await source().read(scope);
    if (state === 'EMPTY' || state === 'REVIEW_REQUIRED') return state;
  } catch { /* No private error details in logs or responses. */ }
  return 'UNAVAILABLE';
}

module.exports = { decisionReader, readDecisionState };
