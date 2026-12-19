'use strict';
const { PERMISSIONS, ADMINISTRATION_TABLE_CONTRACTS } = require('./administrationRegistries');
const { hasExpectedBigQueryTableContract } = require('./bigQueryTableContract');

// A server-only batch names the exact actions, their origins and their complete
// evidence sets. No subjects, recipients or document contents go to the picker.
const ref = id => typeof id === 'string' && /^COR-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id);
const stable = id => typeof id === 'string' && /^[A-Z0-9][A-Z0-9-]{2,119}$/.test(id);
const exact = (o, keys) => o && typeof o === 'object' && Object.keys(o).sort().join(',') === keys;
const unique = arr => new Set(arr).size === arr.length;

function parseBatch(raw, reserved) {
  if (typeof raw !== 'string' || raw.length > 16384) return [];
  try {
    const batch = JSON.parse(raw);
    if (!Array.isArray(batch) || !batch.length || batch.length > 16 ||
        !unique(batch.map(x => x.origin)) || !unique(batch.map(x => x.task))) return [];
    for (const rule of batch) {
      if (!exact(rule, 'origin,phase,rows,task') || !stable(rule.task) || !stable(rule.phase) ||
          !Array.isArray(rule.rows) || !rule.rows.length || rule.rows.length > 8 ||
          !unique(rule.rows.map(x => x.id)) || !rule.rows.some(x => x.id === rule.origin && !x.pdf)) return [];
      for (const row of rule.rows) {
        if (!ref(row.id) || reserved.has(row.id)) return [];
        if (!exact(row, 'id') && !(exact(row, 'id,pdf') && typeof row.pdf === 'string' &&
            /^[a-f0-9]{64}$/.test(row.pdf))) return [];
      }
    }
    return batch;
  } catch { return []; }
}

// Count each id separately so that repetitions cannot conceal a missing row.
// Use the identical predicate for the picker and in the task write transaction.
function matchedRows(table) {
  return `SELECT c.id
    FROM ${table} c JOIN UNNEST(JSON_QUERY_ARRAY(@outgoing_rows)) AS e
      ON c.id = JSON_VALUE(e, '$.id')
    WHERE c.tenant_id=@tenant_id AND c.created_by_user_id=@owner_user_id
      AND c.deleted_at IS NULL AND c.direction='outgoing' AND c.channel='whatsapp'
      AND c.status IN ('in_progress','closed')
      AND ((JSON_VALUE(e, '$.pdf') IS NULL AND c.category='project' AND c.confidentiality='internal')
        OR (c.category='supplier' AND c.confidentiality='confidential'
          AND c.ged_reference=JSON_VALUE(e, '$.pdf')))
    GROUP BY c.id HAVING COUNT(*)=1`;
}

function outgoingGuard(table) {
  return `ASSERT (SELECT COUNT(*) FROM (${matchedRows(table)}))=ARRAY_LENGTH(JSON_QUERY_ARRAY(@outgoing_rows))
    AS 'TASK_SOURCE_UNQUALIFIED';`;
}

function bindOutgoingFollowUp({ outgoingBatch, permissions, bigquery, projectId, datasetId, location,
  tenantId, actorId, executionProjectId, reserved }) {
  if (!outgoingBatch || tenantId !== '2sg' ||
      ![PERMISSIONS.RESOURCES_READ, PERMISSIONS.RESOURCES_WRITE, PERMISSIONS.CORRESPONDENCE_READ]
        .every(p => permissions.includes(p))) return null;
  const rules = parseBatch(outgoingBatch, reserved).filter(rule =>
    !rule.rows.some(x => x.pdf) || permissions.includes(PERMISSIONS.CORRESPONDENCE_RESTRICTED));
  if (!rules.length) return null;
  const table = '`' + projectId + '.' + datasetId + '.administration_correspondence`';
  async function visible(rule) {
    try {
      const [meta] = await bigquery.dataset(datasetId).table('administration_correspondence').getMetadata();
      if (meta.type !== 'TABLE' || meta.expirationTime || meta.timePartitioning?.expirationMs ||
          !hasExpectedBigQueryTableContract(meta, ADMINISTRATION_TABLE_CONTRACTS.administration_correspondence)) return false;
      const [rows] = await bigquery.query({ query: matchedRows(table), location, maximumBytesBilled: '10485760',
        params: { tenant_id: tenantId, owner_user_id: actorId, outgoing_rows: JSON.stringify(rule.rows) } });
      return rows.length === rule.rows.length && rule.rows.every(x => rows.some(row => row.id === x.id));
    } catch { return false; }
  }
  return {
    async choices() {
      const results = await Promise.all(rules.map(async rule => await visible(rule)
        ? { kind: 'correspondence', reference: rule.origin, label: rule.task } : null));
      return results.filter(Boolean);
    },
    async qualify({ origin, links, context, taskReference, captureOutgoing }) {
      const rule = rules.find(x => x.origin === origin.reference);
      if (!rule || (taskReference !== undefined && taskReference !== rule.task) ||
          typeof captureOutgoing !== 'function' || context.project_id !== executionProjectId ||
          context.phase_id !== rule.phase || context.activity_id || links.length !== rule.rows.length ||
          !rule.rows.every(row => links.some(link => link.kind === 'correspondence' && link.reference === row.id)) ||
          !await visible(rule)) return false;
      captureOutgoing(rule);
      return true;
    }
  };
}

module.exports = { bindOutgoingFollowUp, outgoingGuard };
