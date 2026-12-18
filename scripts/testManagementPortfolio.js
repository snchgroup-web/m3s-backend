const assert = require('assert');
const {
  MANAGEMENT_TABLE_CONTRACTS,
  buildManagementPortfolioSchemaStatements,
  buildManagementPortfolioSeedOperations,
  ensureManagementPortfolio,
  createManagementPortfolioHandlers
} = require('../managementPortfolio');

const createBigQuery = outcomes => {
  const calls = [];
  return {
    calls,
    dataset() {
      return { table(name) { return { async getMetadata() {
        const contract = MANAGEMENT_TABLE_CONTRACTS[name];
        return [{ schema: { fields: contract.fields },
          ...(contract.partitionField ? { timePartitioning: { type: 'DAY', field: contract.partitionField } } : {}),
          clustering: { fields: contract.clustering } }];
      } }; } };
    },
    async query(options) {
      calls.push(options);
      const outcome = outcomes.shift();
      if (outcome instanceof Error) throw outcome;
      return outcome || [[]];
    }
  };
};

const createResponse = () => ({
  statusCode: 200,
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; }
});

const config = { projectId: 'project-test', datasetId: 'dataset_test' };

const run = async () => {
  const schemas = buildManagementPortfolioSchemaStatements(config);
  assert.equal(schemas.length, 3);
  assert.match(schemas[0], /management_portfolios/);
  assert.match(schemas[1], /management_dossiers/);
  assert.match(schemas[2], /management_assignments/);
  assert.throws(
    () => buildManagementPortfolioSchemaStatements({ projectId: 'bad`; DROP TABLE x', datasetId: 'dataset_test' }),
    /Invalid BigQuery project identifier/
  );

  const seeds = buildManagementPortfolioSeedOperations({ ...config, tenantId: 'TENANT-2SG' });
  assert.equal(seeds.length, 3);
  assert.equal(seeds[1].params.rows.length, 10);
  assert.equal(seeds[2].params.rows.length, 21);
  assert(seeds[1].params.rows.every(row => row.record_status === 'validated_for_integration'));
  assert(seeds[2].params.rows.every(row => row.assignment_status === 'functionally_validated'));
  assert.match(seeds[0].query, /WHEN NOT MATCHED THEN INSERT/);
  assert.doesNotMatch(seeds[0].query, /WHEN MATCHED/);
  assert.doesNotMatch(seeds[1].query, /WHEN MATCHED|UPDATE|DELETE|CREATE|GRANT/);
  const additions = seeds[1].params.rows.filter(row => ['GD-008', 'GD-009', 'GD-010'].includes(row.dossier_id));
  assert.deepEqual(additions.map(row => row.dossier_id), ['GD-008', 'GD-009', 'GD-010']);
  assert.equal(new Set(seeds[1].params.rows.map(row => row.dossier_id)).size, 10);
  assert(additions.every(row => row.confidentiality === 'internal' &&
    row.responsible_agent_id === '' && row.responsible_status === 'to_confirm' &&
    row.evidence_ged_ref === '' && row.verified_on === '2026-10-14'));
  assert.deepEqual(additions.map(row => row.source_ref), [
    'RH_PROXIMITE_KIT_CANDIDAT.md - V0.5 - 2026-10-14',
    'RH_PROXIMITE_CAPITALISATION.md',
    '2SG_LIVRET_ACCUEIL_MEMBRES_V0_4_20261012.html'
  ]);
  assert(seeds[2].params.rows.every(row => !['GD-008', 'GD-009', 'GD-010'].includes(row.object_id)));

  const schemaAndSeedBq = createBigQuery(Array(6).fill([[]]));
  const result = await ensureManagementPortfolio({
    bigquery: schemaAndSeedBq,
    ...config,
    tenantId: 'TENANT-2SG',
    location: 'EU'
  });
  assert.equal(schemaAndSeedBq.calls.length, 6);
  assert(schemaAndSeedBq.calls.every(call => call.location === 'EU'));
  assert.equal(result.dossiersImported, 10);
  assert.equal(result.assignmentsImported, 21);

  const unauthenticatedBq = createBigQuery([]);
  const unauthenticatedResponse = createResponse();
  await createManagementPortfolioHandlers({
    bigquery: unauthenticatedBq,
    ...config,
    logger: { error: () => {} }
  }).getSummary({}, unauthenticatedResponse);
  assert.equal(unauthenticatedResponse.statusCode, 401);
  assert.equal(unauthenticatedBq.calls.length, 0);

  const summaryBq = createBigQuery([[[{
    active_dossiers: 7,
    total_dossiers: 7,
    restricted_dossiers: 1,
    verified_on: { value: '2026-08-20' }
  }]]]);
  const summaryResponse = createResponse();
  await createManagementPortfolioHandlers({
    bigquery: summaryBq,
    ...config,
    location: 'EU',
    now: () => '2026-08-20T18:00:00.000Z',
    logger: { error: () => {} }
  }).getSummary({ user: { tenantId: 'TENANT-2SG' } }, summaryResponse);
  assert.equal(summaryResponse.statusCode, 200);
  assert.equal(summaryResponse.body.data.active_dossiers, 7);
  assert.equal(summaryResponse.body.data.restricted_dossiers, 1);
  assert.equal(summaryResponse.body.data.verified_on, '2026-08-20');
  assert.equal(summaryBq.calls[0].params.tenant_id, 'TENANT-2SG');
  assert.match(summaryBq.calls[0].query, /COUNTIF\(status='active'/);
  assert.equal('display_title' in summaryResponse.body.data, false);
  assert.equal('source_ref' in summaryResponse.body.data, false);

  const emptyBq = createBigQuery([[[{
    active_dossiers: 0,
    total_dossiers: 0,
    restricted_dossiers: 0,
    verified_on: null
  }]]]);
  const emptyResponse = createResponse();
  await createManagementPortfolioHandlers({
    bigquery: emptyBq,
    ...config,
    logger: { error: () => {} }
  }).getSummary({ user: { tenantId: 'TENANT-2SG' } }, emptyResponse);
  assert.equal(emptyResponse.statusCode, 503);
  assert.equal(emptyResponse.body.code, 'MANAGEMENT_PORTFOLIO_SOURCE_EMPTY');

  const unavailableBq = createBigQuery([new Error('Not found: Table project-test:dataset_test.management_dossiers')]);
  const unavailableResponse = createResponse();
  await createManagementPortfolioHandlers({
    bigquery: unavailableBq,
    ...config,
    logger: { error: () => {} }
  }).getSummary({ user: { tenantId: 'TENANT-2SG' } }, unavailableResponse);
  assert.equal(unavailableResponse.statusCode, 503);
  assert.equal(unavailableResponse.body.code, 'MANAGEMENT_PORTFOLIO_SOURCE_UNAVAILABLE');

  const { PERMISSIONS } = require('../administrationRegistries');
  const { portfolio_id } = require('../referentiels/managementPortfolioSeed.json').portfolio;
  const internal = [PERMISSIONS.RESOURCES_READ];
  const owner = [...internal, PERMISSIONS.RESOURCES_RESTRICTED];
  const sample = { tenant_id: 'tenant', portfolio_id, record_status: 'validated_for_integration',
    status: 'active', dossier_type: 'villa_lr1_incident', confidentiality: 'internal',
    verified_on: { value: '2026-01-02' }, source_ref: 'private link', display_next_action: 'private action' };
  const glass = { ...sample, dossier_type: 'villa_lr1_worksite', dossier_id: 'GD-003', display_state: 'Peinture terminée.' };
  const pump = { ...sample, dossier_id: 'GD-004', display_state: 'Mini-forage clôturé.' };
  const wall = { ...sample, dossier_id: 'GD-011', confidentiality: 'restricted', display_state: 'Travaux clôturés.' };
  const incidents = async (user, incidentResult, expected) => {
    const db = createBigQuery([incidentResult]);
    const response = createResponse();
    response.set = (key, value) => assert.deepEqual([key, value], ['Cache-Control', 'private, no-store']);
    await createManagementPortfolioHandlers({ ...config, bigquery: db }).getIncidents({ user }, response);
    assert.equal(response.statusCode, expected);
    if (expected === 401 || expected === 403) assert.equal(db.calls.length, 0);
    else {
      assert.equal(db.calls.length, 1);
      assert.match(db.calls[0].query, /^SELECT /);
      assert.equal(db.calls[0].params.refs.includes('GD-011'), user.permissions.includes(PERMISSIONS.RESOURCES_RESTRICTED));
    }
    return response.body;
  };
  await incidents(null, [], 401);
  await incidents({ tenantId: 'tenant', permissions: [] }, [], 403);
  const account = { tenantId: 'tenant', permissions: owner };
  const rows = [{ ...glass, tenant_id: 'other' }, glass, pump, wall, { ...pump, display_state: 'older' }];
  const incidentResult = await incidents(account, [rows], 200);
  assert.deepEqual(incidentResult, { success: true, partial: false, data: [
    { id: 'windows', checkedOn: '2026-01-02', status: 'completed' },
    { id: 'water', checkedOn: '2026-01-02', status: 'completed' },
    { id: 'wall', checkedOn: '2026-01-02', status: 'completed' }
  ] });
  const limited = await incidents({ ...account, permissions: internal }, [rows], 200);
  assert.deepEqual(limited.data, incidentResult.data.slice(0, 2));
  assert.equal(limited.partial, false);
  const partial = await incidents(account, [[{ ...glass, record_status: 'draft' }, { ...pump, display_state: '' },
    { ...wall, portfolio_id: 'wrong' }]], 200);
  assert.equal(partial.partial, true);
  assert.deepEqual(partial.data, [{ id: 'water', checkedOn: '2026-01-02', status: 'review' }]);
  await incidents(account, new Error('private'), 503);

  console.log('Management portfolio tests: OK');
};

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
