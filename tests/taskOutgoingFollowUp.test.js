const test = require('node:test');
const assert = require('node:assert/strict');
const { PERMISSIONS: P, ADMINISTRATION_TABLE_CONTRACTS } = require('../administrationRegistries');
const { createStandardisationEvidenceQualifier, I18N_CORRESPONDENCE_ID } = require('../taskStandardisationEvidence');

const makeId = n => 'COR-00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const rows = [{ id: makeId(1) }, { id: makeId(2) }, { id: makeId(3), pdf: 'f'.repeat(64) }];
const rules = [{ task: 'TEST-REVIEW', phase: 'TEST-PHASE', origin: rows[0].id, rows },
  { task: 'TEST-FOLLOWUP', phase: 'TEST-PHASE', origin: rows[1].id, rows: [rows[1]] }];
const evidence = r => ({ kind: 'correspondence', reference: r.id });
const all = [P.RESOURCES_READ, P.RESOURCES_WRITE, P.CORRESPONDENCE_READ, P.CORRESPONDENCE_RESTRICTED];

async function fixture(raw = JSON.stringify(rules), permissions = all) {
  const state = { queries: [], rules: [], hidden: null };
  const c = ADMINISTRATION_TABLE_CONTRACTS.administration_correspondence;
  const bigquery = { dataset: () => ({ table: () => ({ async getMetadata() {
    return [{ type: 'TABLE', schema: { fields: c.fields }, timePartitioning: { type: 'DAY', field: c.partitionField },
      clustering: { fields: c.clustering }, expirationTime: state.expiry }];
  } }) }), async query(q) {
    if (q.params.source_id) return [q.params.source_id === I18N_CORRESPONDENCE_ID
      ? [{ id: q.params.source_id, tenant_id: '2sg', direction: 'internal', confidentiality: 'internal',
        status: 'in_progress', not_deleted: true }] : []];
    state.queries.push(q);
    if (state.error) throw Error('private');
    return [JSON.parse(q.params.outgoing_rows).filter(r => r.id !== state.hidden).map(({ id }) => ({ id }))];
  } };
  const bound = await createStandardisationEvidenceQualifier({ bigquery, projectId: 'test-proj', datasetId: 'test_data',
    outgoingBatch: raw }).bindForActor({ tenantId: '2sg', actorId: 'test-owner', permissions, executionProjectId: 'test-proj' });
  const input = i => ({ source_origin: evidence({ id: rules[i].origin }), source_links: rules[i].rows.map(evidence),
    context: { execution_kind: 'project', phase_id: rules[i].phase, project_id: 'test-proj' }, taskReference: rules[i].task,
    captureOutgoing: rule => state.rules.push(rule) });
  return { state, bound, input };
}

test('two independent origins with one shared item, no recipient, subject or private identifiers in labels', async () => {
  const { state, bound, input } = await fixture();
  const origins = await bound.readSourceOrigins();
  assert.deepEqual(origins.slice(1), rules.map(r => ({ kind: 'correspondence', reference: r.origin, label: r.task })));
  assert.equal(await bound.qualifySources(input(0)), true);
  assert.equal(await bound.qualifySources(input(1)), true);
  assert.deepEqual(state.rules, rules);
  for (const q of state.queries) {
    assert.equal(q.params.owner_user_id, 'test-owner');
    assert.equal(q.params.tenant_id, '2sg');
    assert.match(q.query, /created_by_user_id=@owner_user_id/);
    assert.match(q.query, /tenant_id=@tenant_id/);
    assert.match(q.query, /deleted_at IS NULL.*direction='outgoing'.*channel='whatsapp'/);
    assert.match(q.query, /ged_reference=JSON_VALUE/);
    assert.match(q.query, /category='supplier' AND c.confidentiality='confidential'/);
    assert.match(q.query, /category='project' AND c.confidentiality='internal'/);
    assert.match(q.query, /HAVING COUNT\(\*\)=1/);
    assert.doesNotMatch(q.query, /sender|subject|recipient|INSERT|UPDATE|DELETE|MERGE|GRANT|restricted_hr/);
  }
});

test('missing permissions never qualify a restricted outgoing source', async () => {
  for (const p of all) {
    const { state, bound, input } = await fixture(undefined, all.filter(x => x !== p));
    if (bound) assert.equal(await bound.qualifySources(input(0)), false);
    assert.equal(state.queries.length, 0);
    if (p === P.CORRESPONDENCE_RESTRICTED) assert.equal(await bound.qualifySources(input(1)), true);
  }
});

test('invalid batch or existing origin is ignored without opening unrelated correspondence', async () => {
  for (const raw of ['', 'bad', '[]', JSON.stringify([rules[0], rules[0]]),
    JSON.stringify([{ ...rules[0], origin: rows[2].id }]), JSON.stringify([{ ...rules[0], rows: [...rows, rows[0]] }]),
    JSON.stringify([{ ...rules[0], rows: [...rows, {id: I18N_CORRESPONDENCE_ID}] }]),
    JSON.stringify([{ ...rules[0], rows: [rows[0], {id: makeId(2), pdf: 'fake'}] }])]) {
    const { state, bound, input } = await fixture(raw);
    assert.equal((await bound.readSourceOrigins()).length, 1);
    assert.equal(await bound.qualifySources(input(0)), false);
    assert.equal(state.queries.length, 0);
  }
});

test('wrong phase, wrong task, mixed, incomplete or repeated evidence fail closed', async () => {
  const { state, bound, input } = await fixture();
  const a = input(0);
  for (const extra of [{ source_origin: evidence(rows[1]) }, { source_links: [] },
    { source_links: [...a.source_links, evidence(rows[0])] },
    { source_links: [evidence(rows[0]), evidence(rows[1]), evidence({ id: makeId(7) })] },
    { taskReference: 'OTHER' }, { context: { ...a.context, phase_id: 'OTHER' } },
    { captureOutgoing: undefined }]) assert.equal(await bound.qualifySources({ ...a, ...extra }), false);
  assert.equal(state.queries.length, 0);
});

test('revocation, expiry and query failures disable the selection and are rechecked at write time', async () => {
  const { state, bound, input } = await fixture();
  assert.equal((await bound.readSourceOrigins()).length, 3);
  state.hidden = rows[2].id;
  assert.equal(await bound.qualifySources(input(0)), false);
  assert.equal((await bound.readSourceOrigins()).length, 2);
  state.hidden = null;
  state.error = true;
  assert.equal(await bound.qualifySources(input(0)), false);
  state.error = false;
  state.expiry = '1';
  assert.equal(await bound.qualifySources(input(0)), false);
  assert.deepEqual(state.rules, []);
});
