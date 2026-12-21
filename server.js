/**
 * M3S ERP Backend Server - FIXED VERSION
 * Node.js + Express + BigQuery
 *
 * CORRECTION: Routes adaptées aux appels du frontend
 * Démarrage: npm start
 * Port: http://localhost:3001
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const { BigQuery } = require('@google-cloud/bigquery');
const { createCorsOriginValidator, createCorsErrorHandler } = require('./corsPolicy');
const { createDebugAccessMiddleware, createDebugSampleGuard } = require('./debugAccess');
const { createBoussoleArtifactHandler } = require('./boussoleArtifact');
const { buildFxRateMetadata } = require('./fxRateMetadata');
const { profileNoStore, createOwnProfileHandler, resolveOwnPersonLink } = require('./ownProfile');
const { createIdentityRuntime } = require('./identityRuntime');
const { createTaskRegistryHandlers } = require('./taskRegistry');
const { createTaskReferenceSource } = require('./taskReferenceSource');
const { createFinancialReferenceBridgeCandidate, createFinancialSourceForActorCandidate, financeReferencesEnabled } = require('./taskFinancialReferenceBridgeCandidate');
const { RAILWAY_SOURCE, buildFinancialOperationRegistrationPreparation } = require('./taskFinancialOperationReferences');
const { PREFIX: GED_PREFIX, isPrivateGedRoute, createGedRuntime } = require('./gedPrivate');
const { PREFIX: INSTITUTIONAL_GED_PREFIX, isInstitutionalGedRoute, createInstitutionalHost } = require('./gedInstitutional');
const { PREFIX: RH_INSTITUTIONAL_GED_PREFIX, createHost: createInstitutionalRhHost } = require('./gedInstitutionalRh');
const { PREFIX: OFFERS_GED_PREFIX, createHost: createGedOffersHost } = require('./gedOffers');
const { PREFIX: RH_PREFIX, isPrivateRhRoute } = require('./rhReadRuntime');
const { createRhReadHost } = require('./rhReadBootstrap');
const { createRhDocumentHost } = require('./rhDocumentBootstrap');
const { createQualifiedReturnHost } = require('./rhReturns/rh-return-production-host.cjs');
const { PREFIX: PRODUCTION_SERVICE_PREFIX, isProductionServiceRoute, createProductionServiceHost } = require('./productionServiceRuntime');
const { ownAccountDiagnosticNoStore, registerHistoricalOwnAccountDiagnosticRoute,
  createSanitizedOwnAccountLoader } = require('./ownAccountDiagnostic');
const {
  createMembersDirectoryHandler,
  isFeatureEnabled,
  parseAllowedRoles,
  readDirectoryDocument,
  isRoleAllowed,
} = require('./rh001Directory');
const {
  createIntelligenceDashboardRepository,
  isPublishKeyValid,
} = require('./intelligenceDashboard');
const {
  createAdministrationRegistryHandlers,
  permissionsForAccount: administrationPermissionsForAccount,
} = require('./administrationRegistries');
const {
  createManagementPortfolioHandlers,
} = require('./managementPortfolio');
const {
  PERMISSIONS: FINANCE_PERMISSIONS,
  hasFinancePermissionConfiguration,
  permissionsForAccount: financePermissionsForAccount,
  permissionsForUser: financePermissionsForUser,
  createFinanceAuthorizationMiddleware,
} = require('./financeAccess');
const {
  socialIncomePredicate,
  nonSocialIncomePredicate,
} = require('./financeDataScope');
const { resolveFinanceSources } = require('./financeSources');
const { supportsExpenseAmounts, expenseQueryParams, fields: expenseAmountFields, sourceAmountSelect, maskIncompleteExpenseTotals } = require('./financeExpenseStorage');
const { supportsIncomeAmounts, incomeQueryParams, incomeSourceAmountSelect, maskIncompleteIncomeTotals } = require('./financeIncomeStorage');
const {
  buildSupplierCountQuery,
  normalizeSupplierCount
} = require('./supplierCount');
const {
  buildBeneficiarySourceExpression,
  buildBeneficiaryCountQuery,
  normalizeBeneficiaryCount
} = require('./beneficiaryCount');
const {
  buildDonorCountQuery,
  normalizeDonorCount
} = require('./donorCount');
const {
  numberOrZero,
  normalizeFinanceTransaction,
} = require('./financeTransaction');
const { reconcileTeamAgentAssignment } = require('./teamAgentContract');
const { createBudgetDraftHandlers, resolveBudgetStorageConfig, assertBudgetDatasetPolicy, createBudgetBodyMiddleware,
  createBudgetAccountMiddleware } = require('./financeBudgetDrafts');
const {
  createBudgetObservabilityMiddleware,
  isBudgetRoute,
  normalizeBudgetRoute
} = require('./budgetObservability');
const {
  assertProductionAuthConfiguration,
  createEnvironmentSigningKeyProvider,
  selectSigningKeyProvider,
  signJwtToken,
  verifyJwtToken,
  normalizeLoginIdentifier,
  findUniqueLoginAccount,
  resolveAccountIdentity
} = require('./authConfiguration');

// ============================================================================
// INITIALISATION
// ============================================================================

const app = express();
const PORT = process.env.PORT || 3001;
const NODE_ENV = process.env.NODE_ENV || 'development';
const PROJECT_ID = process.env.BIGQUERY_PROJECT || 'mon-projet-data-2sg';
const DATASET_ID = process.env.BIGQUERY_DATASET || 'm3s_2sg';
const DATASET_LOCATION = 'US';
const CORS_ORIGINS = (process.env.CORS_ORIGIN || 'http://localhost:3000,http://localhost:3001')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);
const CONFIGURED_AUTH_KEY_PROVIDER = createEnvironmentSigningKeyProvider(process.env);
// Pre-provisioning the shared ring must not invalidate legacy sessions before the explicit cutover.
const AUTH_KEY_PROVIDER = selectSigningKeyProvider(process.env, CONFIGURED_AUTH_KEY_PROVIDER);
const AUTH_SECRET = process.env.JWT_SECRET
  || 'm3s-development-secret-change-me';
const API_REQUIRE_AUTH = process.env.API_REQUIRE_AUTH === 'true';
const APP_REVISION = process.env.RAILWAY_GIT_COMMIT_SHA || process.env.APP_REVISION || 'local';
const OFFER_TAXONOMY_PATH = path.join(__dirname, 'referentiels', 'offerTaxonomy.json');
const RH001_DIRECTORY_PATH = path.join(__dirname, 'referentiels', 'rh001MembersDirectory.json');
const RH001_MEMBERS_DIRECTORY_ENABLED = isFeatureEnabled(
  process.env.RH001_MEMBERS_DIRECTORY_ENABLED
);
const RH001_MEMBERS_DIRECTORY_ALLOWED_ROLES = parseAllowedRoles(
  process.env.RH001_MEMBERS_DIRECTORY_ALLOWED_ROLES
);
const INTELLIGENCE_PUBLISH_KEY = process.env.INTELLIGENCE_PUBLISH_KEY || '';
const financeAuthorization = permission => (
  API_REQUIRE_AUTH
    ? createFinanceAuthorizationMiddleware(permission)
    : (_req, _res, next) => next()
);
const requireFinanceRead = financeAuthorization(FINANCE_PERMISSIONS.READ);
const requireFinanceWrite = financeAuthorization(FINANCE_PERMISSIONS.WRITE);
const requireFinanceSocialRead = financeAuthorization(FINANCE_PERMISSIONS.SOCIAL_READ);
const requireFinanceRealEstateRead = financeAuthorization(FINANCE_PERMISSIONS.REAL_ESTATE_READ);
const requireFinanceRealEstateWrite = financeAuthorization(FINANCE_PERMISSIONS.REAL_ESTATE_WRITE);
const socialIncomeWhere = socialIncomePredicate('NATURE_RECETTE');
const nonSocialIncomeWhere = nonSocialIncomePredicate('NATURE_RECETTE');

const parseGoogleCredentials = () => {
  const rawCredentials = process.env.GOOGLE_CREDENTIALS;
  if (!rawCredentials) return null;

  const candidates = [rawCredentials];
  try {
    candidates.push(Buffer.from(rawCredentials, 'base64').toString('utf8'));
  } catch {
    // Keep the raw candidate only.
  }

  for (const candidate of candidates) {
    try {
      const credentials = JSON.parse(candidate);
      if (credentials.client_email && credentials.private_key) {
        return credentials;
      }
    } catch {
      // Try the next representation.
    }
  }

  console.warn('GOOGLE_CREDENTIALS is set but could not be parsed as service account JSON');
  return null;
};

// BigQuery client. Railway uses GOOGLE_CREDENTIALS; local setup can keep config/credentials.json.
const googleCredentials = parseGoogleCredentials();
const bigquery = new BigQuery(
  googleCredentials
    ? { projectId: PROJECT_ID, credentials: googleCredentials }
    : { projectId: PROJECT_ID, keyFilename: path.join(__dirname, 'config', 'credentials.json') }
);
let financeSources = {
  income: 'income',
  expenses: 'expenses',
  location: DATASET_LOCATION,
  resolved: false
};
let expenseAmountsReady = false;
let incomeAmountsReady = false;
const financeTableRef = sourceKey => (
  `\`${PROJECT_ID}.${DATASET_ID}.${financeSources[sourceKey]}\``
);
const financeQueryOptions = query => ({
  query,
  location: financeSources.location || DATASET_LOCATION
});
const requireResolvedFinanceSources = (_req, res, next) => {
  if (financeSources.resolved) return next();
  return res.status(503).json({
    success: false,
    code: financeSources.errorCode || 'FINANCE_SOURCE_UNAVAILABLE',
    error: 'Sources financières temporairement indisponibles'
  });
};
const intelligenceDashboardRepository = createIntelligenceDashboardRepository({
  bigquery,
  projectId: PROJECT_ID,
  datasetId: DATASET_ID,
  location: DATASET_LOCATION
});
const financialReferencesEnabled = financeReferencesEnabled(process.env);
const administrationRegistryHandlers = createAdministrationRegistryHandlers({
  bigquery,
  projectId: PROJECT_ID,
  datasetId: DATASET_ID,
  location: DATASET_LOCATION,
  coordinatedCorrespondenceIds: financialReferencesEnabled
    ? [RAILWAY_SOURCE, buildFinancialOperationRegistrationPreparation().consultation.correspondence_reference]
    : []
});
let taskRegistryHandlers;
const managementPortfolioHandlers = createManagementPortfolioHandlers({
  bigquery,
  projectId: PROJECT_ID,
  datasetId: DATASET_ID,
  location: DATASET_LOCATION
});
const budgetStorage = resolveBudgetStorageConfig(process.env, {
  projectId: PROJECT_ID,
  applicationDatasetId: DATASET_ID,
  defaultLocation: DATASET_LOCATION,
  signingKeyProvider: AUTH_KEY_PROVIDER
});
const budgetDraftHandlers = createBudgetDraftHandlers({
  bigquery,
  projectId: budgetStorage.projectId,
  datasetId: budgetStorage.datasetId || 'finance_budget_storage_disabled',
  location: budgetStorage.location,
  enabled: budgetStorage.enabled,
  disabledReason: budgetStorage.reason
});

const isMissingBigQueryTable = (error) => {
  const message = String(error?.message || '');
  return message.includes('Not found: Table') || message.includes('Not found: Dataset');
};

const runQueryWithFallback = async ({ preferredQuery, fallbackQuery, label }) => {
  try {
    return await bigquery.query({ query: preferredQuery, location: DATASET_LOCATION });
  } catch (error) {
    if (!fallbackQuery || !isMissingBigQueryTable(error)) {
      throw error;
    }
    console.warn(`${label}: table propre indisponible, fallback table historique`);
    return bigquery.query({ query: fallbackQuery, location: DATASET_LOCATION });
  }
};

const readOfferTaxonomy = async () => {
  const raw = await fs.promises.readFile(OFFER_TAXONOMY_PATH, 'utf8');
  return JSON.parse(raw);
};

const findOfferTaxonomyItem = (taxonomy, requestedType) => {
  const normalizedType = String(requestedType || '').trim().toUpperCase();
  const items = Array.isArray(taxonomy.items) ? taxonomy.items : [];

  if (!normalizedType) {
    return null;
  }

  return items.find((item) => (
    String(item.code || '').trim().toUpperCase() === normalizedType ||
    (
      Array.isArray(item.aliases) &&
      item.aliases.some((alias) => String(alias || '').trim().toUpperCase() === normalizedType)
    )
  )) || null;
};

// ============================================================================
// MIDDLEWARE
// ============================================================================

app.use('/api/finance/budget-drafts', createBudgetObservabilityMiddleware({ revision: APP_REVISION }));
app.use(cors({
  origin: createCorsOriginValidator(CORS_ORIGINS),
  credentials: true
}));
app.use('/api/finance/budget-drafts', createBudgetBodyMiddleware());
const generalJsonBody = express.json({ limit: '50mb' });
const generalFormBody = express.urlencoded({ limit: '50mb', extended: true });
const hasPrivateBody = path => isPrivateGedRoute(path) || isInstitutionalGedRoute(path) || isPrivateRhRoute(path) || isProductionServiceRoute(path);
app.use((req, res, next) => hasPrivateBody(req.path) ? next() : generalJsonBody(req, res, next));
app.use((req, res, next) => hasPrivateBody(req.path) ? next() : generalFormBody(req, res, next));

// Logging
app.use((req, res, next) => {
  const route = isInstitutionalGedRoute(req.path) ? INSTITUTIONAL_GED_PREFIX : isProductionServiceRoute(req.path) ? PRODUCTION_SERVICE_PREFIX : isPrivateRhRoute(req.path) ? RH_PREFIX : isBudgetRoute(req.path)
    ? normalizeBudgetRoute(req.path)
    : req.path;
  console.log(`[${new Date().toISOString()}] ${req.method} ${route}`);
  next();
});

// ============================================================================
// AUTH HELPERS
// ============================================================================

const signToken = payload => signJwtToken(payload, {
  provider: AUTH_KEY_PROVIDER,
  fallbackSecret: AUTH_SECRET
});

const parseToken = token => verifyJwtToken(token, {
  provider: CONFIGURED_AUTH_KEY_PROVIDER,
  fallbackSecret: AUTH_SECRET,
  allowLegacyFallback: Boolean(CONFIGURED_AUTH_KEY_PROVIDER && process.env.JWT_SECRET)
});

const authenticateLegacy = (req, res, next) => {
  if (req.user) return next();
  const authHeader = req.get('authorization') || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  const payload = token ? parseToken(token) : null;

  if (!payload) {
    return res.status(401).json({
      success: false,
      error: 'Authentification requise'
    });
  }

  req.user = payload;
  return next();
};

const authenticateRequest = (req, res, next) => identityRuntime.authenticate(req, res, next);
const requireDebugAccess = createDebugAccessMiddleware(authenticateRequest);
const disableProductionDebugSamples = createDebugSampleGuard(NODE_ENV);

const requireAuth = (req, res, next) => {
  const publicPaths = new Set([
    '/auth/login',
    '/health',
    '/info',
    '/api/auth/login',
    '/auth/provider',
    '/api/auth/provider',
    '/api/health',
    '/api/info',
    '/intelligence/latest/publish',
    '/api/intelligence/latest/publish'
  ]);

  if (publicPaths.has(req.path) || publicPaths.has(req.originalUrl)) {
    return next();
  }
  if (!API_REQUIRE_AUTH) return next();
  return authenticateRequest(req, res, next);
};

const getConfiguredUsers = () => {
  if (!process.env.M3S_AUTH_USERS_JSON) return [];

  try {
    const users = JSON.parse(process.env.M3S_AUTH_USERS_JSON);
    return Array.isArray(users) ? users : [];
  } catch (error) {
    console.error('Invalid M3S_AUTH_USERS_JSON:', error.message);
    return [];
  }
};

const countConfiguredAccounts = () => getConfiguredUsers().filter((account) => (
  account
  && typeof account.email === 'string'
  && account.email.trim()
  && account.active !== false
)).length;

const verifyPassword = (account, password) => {
  if (account.passwordHash && account.passwordSalt) {
    const iterations = Number(account.passwordIterations) || 120000;
    const expectedHash = Buffer.from(account.passwordHash, 'base64');
    const actualHash = crypto.pbkdf2Sync(
      password,
      account.passwordSalt,
      iterations,
      expectedHash.length,
      'sha256'
    );

    return (
      actualHash.length === expectedHash.length &&
      crypto.timingSafeEqual(actualHash, expectedHash)
    );
  }

  // Compatibility fallback is restricted to local/demo environments.
  return NODE_ENV !== 'production' && Boolean(account.password && account.password === password);
};

// ============================================================================
// AUTH ROUTES
// ============================================================================

const identityRuntime = createIdentityRuntime({ env: process.env, getAccounts: getConfiguredUsers,
  credentials: googleCredentials, authenticateLegacy });
const gedOffersHost = createGedOffersHost({ env: process.env, identityRuntime, bigquery, credentials: googleCredentials,
  projectId: PROJECT_ID, datasetId: DATASET_ID, origins: CORS_ORIGINS, warn: code => console.warn(code) });
app.use(OFFERS_GED_PREFIX, gedOffersHost.router);
const institutionalRhHost = createInstitutionalRhHost({ env: process.env, identityRuntime, bigquery, credentials: googleCredentials,
  projectId: PROJECT_ID, datasetId: DATASET_ID, origins: CORS_ORIGINS, warn: code => console.warn(code) });
app.use(RH_INSTITUTIONAL_GED_PREFIX, institutionalRhHost.router);
const institutionalGedHost = createInstitutionalHost({ env: process.env, identityRuntime, bigquery, credentials: googleCredentials,
  projectId: PROJECT_ID, datasetId: DATASET_ID, origins: CORS_ORIGINS, warn: code => console.warn(code) });
app.use(INSTITUTIONAL_GED_PREFIX, institutionalGedHost.router);
const productionServiceHost = createProductionServiceHost({env:process.env,identityRuntime,origins:CORS_ORIGINS,
  warn:code=>console.warn(code),validateSources:async(user,track)=>{
    const expected={documents:['GD-005','GD-006'],rh:['GD-008','GD-009']}[track];
    if(!expected)return false;
    let status=200,body;
    await managementPortfolioHandlers.getServiceFollowup({user},{set(){return this;},status(code){status=code;return this;},json(value){body=value;return this;}});
    return status===200&&body?.success===true&&expected.every(id=>body.data.filter(row=>row.dossier_id===id).length===1);
  }});
app.use(PRODUCTION_SERVICE_PREFIX,productionServiceHost.router);
// Closed until the current RH entitlement source and restricted register are qualified.
const rhReadHost = createRhReadHost({ env: process.env, identityRuntime,
  origins: CORS_ORIGINS, warn: code => console.warn(code) });
const rhDocumentHost = createRhDocumentHost({ env: process.env, identityRuntime,
  origins: CORS_ORIGINS, warn: code => console.warn(code) });
const rhReturnHost = createQualifiedReturnHost({ env: process.env, identityRuntime,
  readBindings: rhReadHost.readBindings, origins: CORS_ORIGINS,
  createPool: options => new (require('pg').Pool)(options),
  warn: code => console.warn(code) });
app.use(RH_PREFIX, rhReturnHost.router);
app.use(RH_PREFIX, rhDocumentHost.router);
app.use(RH_PREFIX, rhReadHost.router);
let inspectPaymentSources, runDecisionBackup, checkDecisionBackup;
app.use(GED_PREFIX, createGedRuntime({ env: process.env, identityRuntime, credentials: googleCredentials,
  registerPaymentProbe: probe => { inspectPaymentSources = probe; },
  registerDecisionBackup: (run, check) => { runDecisionBackup = run; checkDecisionBackup = check; },
  // Optional first dossier. Server only. No fallback, discovery or client overrides.
  firstReview: process.env.M3S_CB2_FIRST_READ_JSON ? {
    bigquery, select: () => JSON.parse(process.env.M3S_CB2_FIRST_READ_JSON)
  } : null,
  decisionSource: () => require('./financeDecisionRead').decisionReader({
    bigquery, projectId: PROJECT_ID, datasetId: DATASET_ID
  }),
  salesSource: () => {
    if (!financeSources.resolved || financeSources.income !== 'income' || !incomeAmountsReady)
      throw Error('FINANCE_SOURCE_UNAVAILABLE');
    return require('./financeSalesRead').salesReader({ bigquery, projectId: PROJECT_ID, datasetId: DATASET_ID });
  },
  reviewIncomeSource: () => {
    if (!financeSources.resolved) throw Error('FINANCE_SOURCE_UNAVAILABLE');
    return require('./financePaymentSources').incomeReader({
      bigquery, source: financeTableRef('income').replace(/`/g, ''),
      location: financeSources.location || DATASET_LOCATION, amountsReady: incomeAmountsReady
    });
  },
  // GED authorization stays mandatory even when legacy API_REQUIRE_AUTH is disabled.
  financeRead: createFinanceAuthorizationMiddleware(FINANCE_PERMISSIONS.READ),
  financeWrite: createFinanceAuthorizationMiddleware(FINANCE_PERMISSIONS.WRITE),
  canAttachExpense: req => {
    const permissions = financePermissionsForUser(req.user);
    return permissions.includes(FINANCE_PERMISSIONS.READ) && permissions.includes(FINANCE_PERMISSIONS.WRITE);
  },
  listReviewExpenses: async () => {
    if (!financeSources.resolved) throw Error('FINANCE_SOURCE_UNAVAILABLE');
    // Only the expense reference and caption. The detail route rechecks the unique row and GED scope.
    const [rows] = await bigquery.query(financeQueryOptions(`
      SELECT \`Nr REF\` AS id, DESIGNATION AS description FROM ${financeTableRef('expenses')}
      WHERE LENGTH(TRIM(\`Nr REF\`)) BETWEEN 1 AND 128
      QUALIFY COUNT(*) OVER (PARTITION BY \`Nr REF\`) = 1
      ORDER BY DATE DESC, \`Nr REF\` DESC LIMIT 100`));
    return rows;
  },
  resolveExpense: async (id, { review = false } = {}) => {
    if (typeof id !== 'string' || !id.trim() || id.length > 128 || !financeSources.resolved) return null;
    const table = financeTableRef('expenses');
    const fields = review && expenseAmountsReady ? ', ' + sourceAmountSelect : '';
    const [rows] = await bigquery.query({ query: `SELECT \`Nr REF\` AS id${fields} FROM ${table} WHERE \`Nr REF\`=@id LIMIT 2`,
      params: { id }, location: financeSources.location || DATASET_LOCATION });
    return rows.length === 1 ? { ...rows[0], source: table.replace(/`/g, '') } : null;
  },
  resolveIncome: async id => {
    if (typeof id !== 'string' || !id.trim() || id.length > 128 || !financeSources.resolved) return null;
    const table = financeTableRef('income');
    const [rows] = await bigquery.query({ query: `SELECT ID_RECETTE AS id FROM ${table} WHERE ID_RECETTE=@id LIMIT 2`,
      params: { id }, location: financeSources.location || DATASET_LOCATION });
    return rows.length === 1 ? { id: rows[0].id, source: table.replace(/`/g, '') } : null;
  }
}));
const standardTaskReferences = createTaskReferenceSource({ bigquery, projectId: PROJECT_ID, datasetId: DATASET_ID,
  outgoingBatch: process.env.M3S_TASK_OUTGOING_BATCH_JSON,
  location: DATASET_LOCATION, directoryPath: RH001_DIRECTORY_PATH,
  directoryEnabled: RH001_MEMBERS_DIRECTORY_ENABLED, directoryAllowedRoles: RH001_MEMBERS_DIRECTORY_ALLOWED_ROLES,
  activationEnabled: process.env.M3S_TASK_STANDARDISATION_ENABLED === 'true' });
const financialSourceForActor = async actor => {
  const sourceForActor = createFinancialSourceForActorCandidate({ bigquery, projectId: PROJECT_ID, datasetId: DATASET_ID,
    location: DATASET_LOCATION,
    canReadFinance: principal => financePermissionsForUser(principal).includes(FINANCE_PERMISSIONS.READ),
    loadPerson: async ({ tenantId, assigneeAgentId }) => {
      if (tenantId !== '2sg' || assigneeAgentId !== 'PER-2SG-0001' || !RH001_MEMBERS_DIRECTORY_ENABLED ||
          !isRoleAllowed(actor.role, RH001_MEMBERS_DIRECTORY_ALLOWED_ROLES)) return null;
      const link = await resolveOwnPersonLink({ principal: actor.principal, getAccounts: getConfiguredUsers,
        readDirectory: () => readDirectoryDocument(RH001_DIRECTORY_PATH) });
      if (link.status !== 'ok' || link.person.person_id !== assigneeAgentId || link.person.team !== 'TZH') return null;
      return { id: link.person.person_id, label: link.person.display_name, team_id: link.person.team, active: true };
    } });
  return sourceForActor(actor);
};
taskRegistryHandlers = createTaskRegistryHandlers({ bigquery, projectId: PROJECT_ID, datasetId: DATASET_ID,
  location: DATASET_LOCATION, referenceSource: createFinancialReferenceBridgeCandidate({
    standardSource: standardTaskReferences, financialSourceForActor, enabled: financialReferencesEnabled }) });
app.get('/api/auth/provider', profileNoStore, (_req, res) => res.json(identityRuntime.publicConfig));
app.get('/api/auth/me', identityRuntime.currentAccount);

app.post('/api/auth/login', identityRuntime.guardPasswordLogin, (req, res) => {
  const { email, password } = req.body || {};
  const loginIdentifier = normalizeLoginIdentifier(email);

  if (!loginIdentifier || !password) {
    return res.status(400).json({
      success: false,
      error: 'Email et mot de passe requis'
    });
  }

  const users = getConfiguredUsers();
  const singleAccountLoginEmail = process.env.M3S_AUTH_SINGLE_ACCOUNT_LOGIN_EMAIL;
  const singleAccountSourceEmailSha256 = process.env.M3S_AUTH_SINGLE_ACCOUNT_SOURCE_EMAIL_SHA256;
  const account = findUniqueLoginAccount(users, loginIdentifier,
    { singleAccountLoginEmail, singleAccountSourceEmailSha256 });

  if (!account || !verifyPassword(account, password)) {
    return res.status(401).json({
      success: false,
      error: 'Email ou mot de passe incorrect'
    });
  }

  const accountIdentity = resolveAccountIdentity(account, process.env);
  if (!accountIdentity) {
    return res.status(401).json({ success: false, error: 'Email ou mot de passe incorrect' });
  }
  const user = {
    ...accountIdentity,
    email: singleAccountLoginEmail || account.email,
    name: account.name || account.email,
    role: account.role || 'Utilisateur',
    permissions: [...new Set([
      ...administrationPermissionsForAccount(account),
      ...financePermissionsForAccount(account)
    ])],
    permissionsExplicit: Array.isArray(account.permissions),
    financePermissionsExplicit: hasFinancePermissionConfiguration(account)
  };

  res.json({
    success: true,
    token: signToken(user),
    user
  });
});

const ownAccountDiagnosticEnabled = process.env.M3S_OWN_ACCOUNT_DIAGNOSTIC_ENABLED === 'true';
if (ownAccountDiagnosticEnabled) {
  app.use('/api/auth/account-diagnostic', ownAccountDiagnosticNoStore);
}
app.use('/api/auth/profile', profileNoStore);
app.use('/api', requireAuth);
app.get('/api/auth/profile', authenticateRequest, createOwnProfileHandler({
  getAccounts: getConfiguredUsers,
  readDirectory: () => readDirectoryDocument(RH001_DIRECTORY_PATH)
}));
registerHistoricalOwnAccountDiagnosticRoute(app, {
  enabled: ownAccountDiagnosticEnabled && identityRuntime.mode === 'legacy',
  verifyToken: parseToken,
  loadAccounts: createSanitizedOwnAccountLoader(getConfiguredUsers)
});
app.use('/api/debug', requireDebugAccess);

// Administration registries always require an authenticated, tenant-scoped identity.
app.get('/api/administration/resources', authenticateRequest, administrationRegistryHandlers.listResources);
app.post('/api/administration/resources', authenticateRequest, administrationRegistryHandlers.createResource);
app.put('/api/administration/resources/:id', authenticateRequest, administrationRegistryHandlers.updateResource);
app.delete('/api/administration/resources/:id', authenticateRequest, administrationRegistryHandlers.deleteResource);
app.get('/api/administration/correspondence', authenticateRequest, administrationRegistryHandlers.listCorrespondence);
app.post('/api/administration/correspondence', authenticateRequest, administrationRegistryHandlers.createCorrespondence);
app.put('/api/administration/correspondence/:id', authenticateRequest, administrationRegistryHandlers.updateCorrespondence);
app.delete('/api/administration/correspondence/:id', authenticateRequest, administrationRegistryHandlers.deleteCorrespondence);
app.get('/api/administration/audit', authenticateRequest, administrationRegistryHandlers.listAuditEvents);
app.get('/api/management/portfolio/incidents', authenticateRequest, managementPortfolioHandlers.getIncidents);
app.get('/api/management/portfolio/summary', authenticateRequest, managementPortfolioHandlers.getSummary);
app.get('/api/production/service-followup', authenticateRequest, managementPortfolioHandlers.getServiceFollowup);

// No schema bootstrap. Budget routes never inherit the legacy Finance authentication bypass.
const requireCurrentBudgetAccount = createBudgetAccountMiddleware({
  getAccounts: getConfiguredUsers,
  defaultTenantId: process.env.M3S_DEFAULT_TENANT_ID || '2sg'
});
app.use('/api/finance/budget-drafts', authenticateRequest, requireCurrentBudgetAccount);
app.get('/api/finance/budget-drafts/capabilities', budgetDraftHandlers.capabilities);
app.get('/api/finance/budget-drafts', budgetDraftHandlers.list);
app.get('/api/finance/budget-drafts/:id', budgetDraftHandlers.get);
app.post('/api/finance/budget-drafts', budgetDraftHandlers.create);
app.put('/api/finance/budget-drafts/:id', budgetDraftHandlers.update);

// ============================================================================
// 2SG INTELLIGENCE DASHBOARD
// ============================================================================

app.post('/api/intelligence/latest/publish', async (req, res) => {
  if (!INTELLIGENCE_PUBLISH_KEY) {
    return res.status(503).json({ success: false, error: 'Publication Intelligence non configurée' });
  }
  if (!isPublishKeyValid(req.get('x-m3s-publish-key'), INTELLIGENCE_PUBLISH_KEY)) {
    return res.status(401).json({ success: false, error: 'Clé de publication invalide' });
  }

  try {
    const data = await intelligenceDashboardRepository.publish(req.body);
    return res.json({ success: true, data });
  } catch (error) {
    const isValidationError = /doit |invalide|requis/.test(String(error.message || ''));
    console.error('Intelligence publication error:', error.message);
    return res.status(isValidationError ? 400 : 500).json({
      success: false,
      error: isValidationError ? error.message : 'Publication Intelligence impossible'
    });
  }
});

app.get('/api/intelligence/latest', async (req, res) => {
  try {
    const data = await intelligenceDashboardRepository.getLatestMetadata();
    return res.json({ success: true, data });
  } catch (error) {
    console.error('Intelligence metadata error:', error.message);
    return res.status(500).json({ success: false, error: 'Lecture Intelligence indisponible' });
  }
});

app.get('/api/intelligence/latest/:artifact(html|pdf|reference)', async (req, res) => {
  try {
    const artifact = await intelligenceDashboardRepository.getLatestArtifact(req.params.artifact);
    if (!artifact) return res.status(404).json({ success: false, error: 'Aucune édition disponible' });

    const date = artifact.editionDate || 'latest';
    if (req.params.artifact === 'html') {
      res.type('html').set('Content-Disposition', `inline; filename="2SG_Intelligence_Dashboard_${date}.html"`);
      return res.send(artifact.content);
    }
    if (req.params.artifact === 'pdf') {
      res.type('pdf').set('Content-Disposition', `inline; filename="2SG_Intelligence_Dashboard_${date}.pdf"`);
      return res.send(Buffer.from(artifact.content, 'base64'));
    }

    res.type('text/markdown').set('Content-Disposition', `inline; filename="M3S_Referentiel_Intelligence_${date}.md"`);
    return res.send(artifact.content);
  } catch (error) {
    console.error('Intelligence artifact error:', error.message);
    return res.status(500).json({ success: false, error: 'Livrable Intelligence indisponible' });
  }
});

// The Boussole contains internal governance context and must never be a public static asset.
app.get('/api/boussole/latest/html', authenticateRequest, createBoussoleArtifactHandler({
  credentials: googleCredentials,
  usePublished: process.env.RAILWAY_ENVIRONMENT_NAME === 'production' &&
    require('./gedPrivatePolicy').digest(process.env.RAILWAY_PROJECT_ID + '/' + process.env.RAILWAY_SERVICE_ID) ===
      '193282d45a1acbcd54fb48cfca05bc754fc6780fa1db845ee2b0793dd1ad4686'
}));

app.get('/api/glossary/registry', authenticateRequest, async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  try {
    const [rows] = await bigquery.dataset(DATASET_ID).table('glossaire_central_consultation')
      .getRows({ maxResults: 2 });
    if (rows.length !== 1) throw new Error('Invalid registry size');
    const registry = JSON.parse(rows[0].payload);
    if (registry.sourceId !== 'DOC_000178' || !Array.isArray(registry.entries) || !registry.entries.length) {
      throw new Error('Invalid registry');
    }
    res.json(registry);
  } catch {
    res.status(503).json({ error: 'Glossaire central indisponible' });
  }
});

// ============================================================================
// HEALTH CHECK
// ============================================================================

app.get('/api/health', async (req, res) => {
  try {
    const query = 'SELECT 1 AS ok';
    await bigquery.query({ query, location: DATASET_LOCATION });

    res.json({
      status: 'ok',
      service: 'M3S Backend',
      version: '1.0.0',
      timestamp: new Date().toISOString(),
      bigquery: 'connected',
      project: PROJECT_ID,
      dataset: DATASET_ID,
      revision: APP_REVISION
    });
  } catch (error) {
    console.error('Health check BigQuery error:', {
      message: error.message,
      code: error.code,
      reason: error.errors?.[0]?.reason
    });

    res.status(500).json({
      status: 'error',
      service: 'M3S Backend',
      bigquery: 'error',
      project: PROJECT_ID,
      dataset: DATASET_ID,
      datasetLocation: DATASET_LOCATION,
      revision: APP_REVISION,
      error: error.message,
      code: error.code,
      reason: error.errors?.[0]?.reason || null,
      timestamp: new Date().toISOString()
    });
  }
});

app.get('/api/debug/documents', async (req, res) => {
  try {
    const query = `SELECT COUNT(*) as count FROM \`${PROJECT_ID}.${DATASET_ID}.documents_inventory\``;
    const [rows] = await bigquery.query({ query, location: DATASET_LOCATION });

    res.json({
      success: true,
      service: 'M3S Backend',
      revision: APP_REVISION,
      table: `${PROJECT_ID}.${DATASET_ID}.documents_inventory`,
      count: rows[0]?.count || 0,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('Debug documents table error:', {
      message: error.message,
      code: error.code,
      reason: error.errors?.[0]?.reason
    });

    res.status(500).json({
      success: false,
      service: 'M3S Backend',
      revision: APP_REVISION,
      table: `${PROJECT_ID}.${DATASET_ID}.documents_inventory`,
      error: error.message,
      code: error.code,
      reason: error.errors?.[0]?.reason || null,
      timestamp: new Date().toISOString()
    });
  }
});

app.get('/api/debug/config', (req, res) => {
  res.json({
    service: 'M3S Backend',
    revision: APP_REVISION,
    environment: process.env.NODE_ENV || 'development',
    project: PROJECT_ID,
    dataset: DATASET_ID,
    datasetLocation: DATASET_LOCATION,
    corsOrigins: CORS_ORIGINS,
    apiRequireAuth: API_REQUIRE_AUTH,
    hasGoogleCredentialsEnv: Boolean(process.env.GOOGLE_CREDENTIALS),
    googleCredentialsParsed: Boolean(googleCredentials),
    hasLocalCredentialsPath: !googleCredentials,
    timestamp: new Date().toISOString()
  });
});

app.get('/api/debug/bigquery', async (req, res) => {
  try {
    const [rows] = await bigquery.query({
      query: 'SELECT 1 AS ok',
      location: DATASET_LOCATION
    });

    res.json({
      success: true,
      service: 'M3S Backend',
      revision: APP_REVISION,
      project: PROJECT_ID,
      dataset: DATASET_ID,
      datasetLocation: DATASET_LOCATION,
      result: rows[0] || null,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('Debug BigQuery error:', {
      message: error.message,
      code: error.code,
      reason: error.errors?.[0]?.reason
    });

    res.status(500).json({
      success: false,
      service: 'M3S Backend',
      revision: APP_REVISION,
      project: PROJECT_ID,
      dataset: DATASET_ID,
      datasetLocation: DATASET_LOCATION,
      error: error.message,
      code: error.code,
      reason: error.errors?.[0]?.reason || null,
      timestamp: new Date().toISOString()
    });
  }
});

app.get('/api/debug/tables', async (req, res) => {
  try {
    const [tables] = await bigquery.dataset(DATASET_ID).getTables();

    res.json({
      success: true,
      service: 'M3S Backend',
      revision: APP_REVISION,
      project: PROJECT_ID,
      dataset: DATASET_ID,
      tables: tables.map((table) => table.id).sort(),
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('Debug tables error:', {
      message: error.message,
      code: error.code,
      reason: error.errors?.[0]?.reason
    });

    res.status(500).json({
      success: false,
      service: 'M3S Backend',
      revision: APP_REVISION,
      project: PROJECT_ID,
      dataset: DATASET_ID,
      error: error.message,
      code: error.code,
      reason: error.errors?.[0]?.reason || null,
      timestamp: new Date().toISOString()
    });
  }
});

app.get('/api/debug/schema', async (req, res) => {
  const tableName = String(req.query.table || '').trim();
  if (!/^[A-Za-z0-9_]+$/.test(tableName)) {
    return res.status(400).json({
      success: false,
      error: 'Query parameter table is required and must contain only letters, numbers, or underscores'
    });
  }

  try {
    const [metadata] = await bigquery.dataset(DATASET_ID).table(tableName).getMetadata();
    const fields = metadata.schema?.fields || [];

    res.json({
      success: true,
      service: 'M3S Backend',
      revision: APP_REVISION,
      project: PROJECT_ID,
      dataset: DATASET_ID,
      table: tableName,
      fields: fields.map((field) => ({
        name: field.name,
        type: field.type,
        mode: field.mode || 'NULLABLE'
      })),
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('Debug schema error:', {
      table: tableName,
      message: error.message,
      code: error.code,
      reason: error.errors?.[0]?.reason
    });

    res.status(500).json({
      success: false,
      service: 'M3S Backend',
      revision: APP_REVISION,
      project: PROJECT_ID,
      dataset: DATASET_ID,
      table: tableName,
      error: error.message,
      code: error.code,
      reason: error.errors?.[0]?.reason || null,
      timestamp: new Date().toISOString()
    });
  }
});

app.get('/api/debug/sample', disableProductionDebugSamples, async (req, res) => {
  const tableName = String(req.query.table || '').trim();
  const limit = Math.min(parseInt(req.query.limit, 10) || 5, 10);

  if (!/^[A-Za-z0-9_]+$/.test(tableName)) {
    return res.status(400).json({
      success: false,
      error: 'Query parameter table is required and must contain only letters, numbers, or underscores'
    });
  }

  try {
    const query = `SELECT * FROM \`${PROJECT_ID}.${DATASET_ID}.${tableName}\` LIMIT ${limit}`;
    const [rows] = await bigquery.query({ query, location: DATASET_LOCATION });

    res.json({
      success: true,
      service: 'M3S Backend',
      revision: APP_REVISION,
      project: PROJECT_ID,
      dataset: DATASET_ID,
      table: tableName,
      rows,
      count: rows.length,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('Debug sample error:', {
      table: tableName,
      message: error.message,
      code: error.code,
      reason: error.errors?.[0]?.reason
    });

    res.status(500).json({
      success: false,
      service: 'M3S Backend',
      revision: APP_REVISION,
      project: PROJECT_ID,
      dataset: DATASET_ID,
      table: tableName,
      error: error.message,
      code: error.code,
      reason: error.errors?.[0]?.reason || null,
      timestamp: new Date().toISOString()
    });
  }
});

// ============================================================================
// API ROUTES - FINANCE (EXPENSES)
// ============================================================================

app.get('/api/finance/expenses', requireFinanceRead, requireResolvedFinanceSources, async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 100;
    const offset = parseInt(req.query.offset) || 0;

    const query = `
      SELECT
        \`Nr REF\` as id,
        \`Nr REF\` as ref,
        DESIGNATION as description,
        CHF as montant,
        CHF as montant_chf,
        CFA as montant_cfa,
        SAFE_DIVIDE(CFA, NULLIF(CHF, 0)) as taux_fx,
        ${expenseAmountsReady ? "COALESCE(ORIGINAL_CURRENCY, 'CHF')" : "'CHF'"} as devise_origine,
        ${expenseAmountsReady ? 'COALESCE(CAST(TOTAL_PAID AS FLOAT64), CHF)' : 'CHF'} as montant_origine,
        ${expenseAmountsReady ? sourceAmountSelect : 'NULL AS amount_contract_version, NULL AS source_amounts'},
        PAIEMENT as type,
        \`RUBRIQUE DEP\` as category,
        DATE as date_created,
        COALESCE(NULLIF(DEPARTEMENT, ''),
          CASE UPPER(REPLACE(BU, '_', ''))
            WHEN 'ADMINORG' THEN 'Administration'
            WHEN 'IMMO' THEN 'Finances'
            WHEN 'SOCIAL' THEN 'Finances'
            WHEN 'IMPORTEXPORT' THEN 'Commercial & CRM'
            ELSE BU END) as departement,
        COALESCE(NULLIF(TEAM, ''),
          CASE WHEN UPPER(PAYS) = 'CH' THEN 'Team_ZH'
               WHEN UPPER(PAYS) = 'SN' THEN 'Team_SN'
               ELSE NULL END) as team,
        PHASE as phase_projet,
        \` AGENT\` as agent,
        FOURNISSEUR as fournisseur,
        PAYS as pays,
        COMMENTAIRES as commentaire
      FROM ${financeTableRef('expenses')}
      ORDER BY DATE DESC
      LIMIT ${limit} OFFSET ${offset}
    `;

    const options = financeQueryOptions(query);
    const [rows] = await bigquery.query(options);

    console.log(`✅ Expenses returned: ${rows.length} rows`);

    res.json({
      success: true,
      capabilities: { expense_amount_contract: expenseAmountsReady ? 2 : 1 },
      data: rows,
      count: rows.length,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('Expenses Error:', error.message);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

app.get('/api/suppliers/count', requireFinanceRead, requireResolvedFinanceSources, async (req, res) => {
  try {
    const stockAssetsTable = `\`${PROJECT_ID}.${DATASET_ID}.stocks_actifs_propres\``;
    const query = buildSupplierCountQuery({
      financeExpensesTable: financeTableRef('expenses'),
      stockAssetsTable
    });
    const [rows] = await bigquery.query(financeQueryOptions(query));
    const total = normalizeSupplierCount(rows[0]?.total);

    res.json({
      success: true,
      total,
      source_scope: ['finance_expenses', 'stocks_actifs_propres'],
      normalization: 'TRIM + UPPER',
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('Supplier count error:', error.message);
    res.status(500).json({
      success: false,
      code: 'SUPPLIER_COUNT_UNAVAILABLE',
      error: 'Compteur global des fournisseurs temporairement indisponible'
    });
  }
});

app.get('/api/beneficiaries/count', requireFinanceSocialRead, requireResolvedFinanceSources, async (req, res) => {
  try {
    const query = buildBeneficiaryCountQuery({
      financeIncomeTable: financeTableRef('income')
    });
    const [rows] = await bigquery.query(financeQueryOptions(query));
    const total = normalizeBeneficiaryCount(rows[0]?.total);

    res.json({
      success: true,
      total,
      source_scope: ['finance_social_income'],
      counted_field: 'CLIENT_BENEFICIAIRE',
      normalization: 'TRIM + UPPER',
      counting_unit: 'distinct_beneficiary_unit',
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('Beneficiary count error:', error.message);
    res.status(500).json({
      success: false,
      code: 'BENEFICIARY_COUNT_UNAVAILABLE',
      error: 'Compteur global des bénéficiaires temporairement indisponible'
    });
  }
});

app.get('/api/donors/count', async (req, res) => {
  try {
    const stockAssetsTable = `\`${PROJECT_ID}.${DATASET_ID}.stocks_actifs_propres\``;
    const query = buildDonorCountQuery({ stockAssetsTable });
    const [rows] = await bigquery.query({ query, location: DATASET_LOCATION });
    const total = normalizeDonorCount(rows[0]?.total);

    res.json({
      success: true,
      total,
      source_scope: ['stocks_actifs_propres_donation_candidates'],
      counted_field: 'fournisseur',
      normalization: 'TRIM + UPPER',
      counting_unit: 'distinct_identified_donor',
      limitation: 'candidate_register_without_master_donor_identity',
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('Donor count error:', error.message);
    res.status(500).json({
      success: false,
      code: 'DONOR_COUNT_UNAVAILABLE',
      error: 'Compteur des donateurs identifiés temporairement indisponible'
    });
  }
});

// ============================================================================
// API ROUTES - FINANCE (INCOME)
// ============================================================================

app.get('/api/finance/income', requireFinanceRead, requireResolvedFinanceSources, async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 100;
    const offset = parseInt(req.query.offset) || 0;

    const query = `
      SELECT
        ID_RECETTE as id,
        ID_RECETTE as ref,
        ${incomeAmountsReady ? incomeSourceAmountSelect : 'NULL AS amount_contract_version, NULL AS source_amounts'},
        DESIGNATION as description,
        MONTANT_SAISI as montant_origine,
        DEVISE_SAISIE as devise_origine,
        MONTANT_CHF as montant,
        MONTANT_CHF as montant_chf,
        MONTANT_CFA as montant_cfa,
        TAUX_FX_APPLIQUE as taux_fx,
        TAUX_FX_APPLIQUE as taux_fx_applique,
        TAUX_REF_AUTO as taux_fx_reference,
        MODE_ENCAISSEMENT as type,
        NATURE_RECETTE as category,
        DATE as date_created,
        COALESCE(NULLIF(DEPARTEMENT, ''),
          CASE UPPER(REPLACE(BU, '_', ''))
            WHEN 'ADMINORG' THEN 'Administration'
            WHEN 'IMMO' THEN 'Finances'
            WHEN 'SOCIAL' THEN 'Finances'
            WHEN 'IMPORTEXPORT' THEN 'Commercial & CRM'
            ELSE BU END) as departement,
        TEAM as team,
        PHASE as phase_projet,
        AGENT as agent,
        PAYS as pays,
        COMMENTAIRE as commentaire
      FROM ${financeTableRef('income')}
      WHERE ${nonSocialIncomeWhere}
      ORDER BY DATE DESC
      LIMIT ${limit} OFFSET ${offset}
    `;

    const options = financeQueryOptions(query);
    const [rows] = await bigquery.query(options);

    console.log(`✅ Income returned: ${rows.length} rows`);

    res.json({
      success: true,
      capabilities: { income_amount_contract: incomeAmountsReady ? 2 : 1 },
      data: rows,
      count: rows.length,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('Income Error:', error.message);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// ============================================================================
// API ROUTES - FINANCE (FLUX SOCIAUX RECLASSES)
// ============================================================================

app.get('/api/finance/social', requireFinanceSocialRead, requireResolvedFinanceSources, async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 200, 500);
    const offset = parseInt(req.query.offset, 10) || 0;
    const query = `
      SELECT
        ID_RECETTE as id,
        ID_RECETTE as ref,
        DATE as date_created,
        DESIGNATION as description,
        NATURE_RECETTE as category,
        MONTANT_CHF as montant_chf,
        MONTANT_CFA as montant_cfa,
        TAUX_FX_APPLIQUE as taux_fx,
        TAUX_FX_APPLIQUE as taux_fx_applique,
        TAUX_REF_AUTO as taux_fx_reference,
        'Aide sociale' as nature_sociale,
        ${buildBeneficiarySourceExpression()} as beneficiaire,
        AGENT as agent,
        TEAM as team,
        COALESCE(NULLIF(DEPARTEMENT, ''), 'Finances') as departement,
        PHASE as phase_projet,
        PAYS as pays,
        COMMENTAIRE as commentaire
      FROM ${financeTableRef('income')}
      WHERE ${socialIncomeWhere}
      ORDER BY DATE DESC, ID_RECETTE DESC
      LIMIT ${limit} OFFSET ${offset}
    `;

    const [rows] = await bigquery.query(financeQueryOptions(query));
    const totalChf = rows.reduce((sum, row) => sum + numberOrZero(row.montant_chf), 0);
    const totalCfaHistorique = rows.reduce((sum, row) => sum + numberOrZero(row.montant_cfa), 0);
    const years = rows
      .map((row) => String(row.date_created?.value || row.date_created || '').slice(0, 4))
      .filter((year) => /^\d{4}$/.test(year));

    res.json({
      success: true,
      data: rows,
      count: rows.length,
      summary: {
        total_chf: Number(totalChf.toFixed(2)),
        total_cfa_historique: Math.round(totalCfaHistorique),
        premiere_annee: years.length ? Math.min(...years.map(Number)) : null,
        derniere_annee: years.length ? Math.max(...years.map(Number)) : null
      },
      classification: {
        source_table: financeSources.income,
        rule: 'NATURE_RECETTE = Aide Sociale Menage',
        accounting_scope: 'hors recettes exploitation'
      },
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('Social Finance Error:', error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

const loadTeamAgentMembers = async () => {
  const directory = await readDirectoryDocument(RH001_DIRECTORY_PATH);
  return directory.records.filter((member) => member.active !== false);
};

const applyTeamAgentContract = async (row) => {
  if (!row.team && !row.agent) return { row, warnings: [] };

  let members = [];
  let directoryAvailable = true;
  try {
    members = await loadTeamAgentMembers();
  } catch (error) {
    directoryAvailable = false;
    console.warn('Team-Agent contract: RH-001 unavailable:', error.message);
  }

  const result = reconcileTeamAgentAssignment(row, members, { directoryAvailable });
  if (result.errors.length) {
    throw new Error(result.errors.map((error) => error.message).join(' '));
  }

  return {
    row: { ...row, team: result.team, agent: result.agent },
    warnings: result.warnings
  };
};
app.post('/api/finance/expenses', requireFinanceWrite, requireResolvedFinanceSources, async (req, res) => {
  try {
    if (req.body.amount_contract_version === 2 && !expenseAmountsReady) throw new Error('Expense source amounts unavailable');
    const normalizedRow = normalizeFinanceTransaction(req.body, `DEP-APP-${Date.now()}`, 'expense');
    const { row, warnings } = await applyTeamAgentContract(normalizedRow);
    const extended = row.amount_contract_version === 2;
    await bigquery.query({
      query: `INSERT INTO ${financeTableRef('expenses')}
        (\`Nr REF\`, DATE, DESIGNATION, CHF, CFA, PAIEMENT, \`POSTE  \`, \`OPERATION \`,
         \`RUBRIQUE DEP\`, BU, DEPARTEMENT, TEAM, PHASE, \` AGENT\`, FOURNISSEUR, PAYS, COMMENTAIRES${extended ? ', ' + Object.keys(expenseAmountFields).join(', ') : ''})
        VALUES (@id,@date,@description,@montant_chf,@montant_cfa,@type,'','',@categorie,
                '',@departement,@team,@phase_projet,@agent,@fournisseur,@pays,@commentaire${extended ? ', ' + Object.values(expenseAmountFields).map(name => '@' + name).join(', ') : ''})`,
      ...(extended ? expenseQueryParams(row) : { params: row }), location: financeSources.location || DATASET_LOCATION
    });
    res.status(201).json({ success: true, data: row, warnings });
  } catch (error) {
    console.error('Create Expense Error:', error.message);
    res.status(400).json({ success: false, error: error.message });
  }
});

app.put('/api/finance/expenses/:id', requireFinanceWrite, requireResolvedFinanceSources, async (req, res) => {
  try {
    if (req.body.amount_contract_version === 2 && !expenseAmountsReady) throw new Error('Expense source amounts unavailable');
    const normalizedRow = normalizeFinanceTransaction(req.body, String(req.params.id || ''), 'expense');
    const { row, warnings } = await applyTeamAgentContract(normalizedRow);
    const extended = row.amount_contract_version === 2;
    const [job] = await bigquery.createQueryJob({
      query: `UPDATE ${financeTableRef('expenses')}
        SET DATE=@date, DESIGNATION=@description, CHF=@montant_chf, CFA=@montant_cfa,
            PAIEMENT=@type, \`RUBRIQUE DEP\`=@categorie, DEPARTEMENT=@departement, TEAM=@team,
            PHASE=@phase_projet, \` AGENT\`=@agent, FOURNISSEUR=@fournisseur,
            PAYS=@pays, COMMENTAIRES=@commentaire
            ${extended ? ', ' + Object.entries(expenseAmountFields).map(([column, param]) => column + '=@' + param).join(', ') : ''}
            WHERE \`Nr REF\`=@id ${expenseAmountsReady ? (extended ? 'AND AMOUNT_CONTRACT_VERSION = 2' : 'AND AMOUNT_CONTRACT_VERSION IS NULL') : ''}`,
      ...(extended ? expenseQueryParams(row) : { params: row }), location: financeSources.location || DATASET_LOCATION
    });
    await job.getQueryResults();
    const [metadata] = await job.getMetadata();
    if (Number(metadata?.statistics?.query?.numDmlAffectedRows) !== 1) throw new Error('Expense update not confirmed; reload the register');
    res.json({ success: true, data: row, warnings });
  } catch (error) {
    console.error('Update Expense Error:', error.message);
    res.status(400).json({ success: false, error: error.message });
  }
});

app.delete('/api/finance/expenses/:id', requireFinanceWrite, requireResolvedFinanceSources, async (req, res) => {
  try {
    const id = String(req.params.id || '');
    await bigquery.query({ query: `DELETE FROM ${financeTableRef('expenses')} WHERE \`Nr REF\`=@id`, params: { id }, location: financeSources.location || DATASET_LOCATION });
    res.json({ success: true, id });
  } catch (error) {
    console.error('Delete Expense Error:', error.message);
    res.status(400).json({ success: false, error: error.message });
  }
});

app.post('/api/finance/income', requireFinanceWrite, requireResolvedFinanceSources, async (req, res) => {
  try {
    if (req.body.amount_contract_version === 2 && !incomeAmountsReady) throw new Error('Income source amounts unavailable');
    const normalizedRow = normalizeFinanceTransaction(req.body, `REC-APP-${Date.now()}`, 'income');
    const { row, warnings } = await applyTeamAgentContract(normalizedRow);
    const extended = row.amount_contract_version === 2;
    await bigquery.query({
      query: `INSERT INTO ${financeTableRef('income')}
        (ID_RECETTE,DATE,DESIGNATION,MONTANT_SAISI,DEVISE_SAISIE,MONTANT_CHF,MONTANT_CFA,
         MODE_ENCAISSEMENT,TYPE_BUDGETAIRE,NATURE_RECETTE,MODE_TAUX,PERIODE_REF,
         TAUX_REF_AUTO,TAUX_FX_SAISI,TAUX_FX_APPLIQUE,DEVISE_CIBLE,SENS_TRESORERIE,
         BU,DEPARTEMENT,PHASE,SOUS_PHASE,TEAM,AGENT,PAYS,COMMENTAIRE,\`Année\`${extended ? ',AMOUNT_CONTRACT_VERSION,CONVERSION_SOURCE' : ''})
        VALUES (@id,@date,@description,@montant_origine,@devise_origine,@montant_chf,@montant_cfa,
         @type,'',@categorie,
         ${extended ? "'Montants source documentes'" : "IF(@taux_fx_reference > 0,'Reference et applique distincts','Applique communique')"},
         IF(@taux_fx_reference > 0,CAST(DATE(@date) AS STRING),NULL),NULLIF(@taux_fx_reference,0),
         @taux_fx_applique,@taux_fx_applique,
         ${extended ? "IF(@taux_fx_applique IS NULL,NULL,IF(@devise_origine='CHF','CFA','CHF'))" : "IF(@devise_origine='CHF','CFA','CHF')"},'Entree','',@departement,@phase_projet,'',
         @team,@agent,@pays,@commentaire,@annee${extended ? ',@amount_contract_version,@conversion_source' : ''})`,
      ...(extended ? incomeQueryParams(row) : { params: row }), location: financeSources.location || DATASET_LOCATION
    });
    res.status(201).json({ success: true, data: row, warnings });
  } catch (error) {
    console.error('Create Income Error:', error.message);
    res.status(400).json({ success: false, error: error.message });
  }
});

app.put('/api/finance/income/:id', requireFinanceWrite, requireResolvedFinanceSources, async (req, res) => {
  try {
    if (req.body.amount_contract_version === 2 && !incomeAmountsReady) throw new Error('Income source amounts unavailable');
    const normalizedRow = normalizeFinanceTransaction(req.body, String(req.params.id || ''), 'income');
    const { row, warnings } = await applyTeamAgentContract(normalizedRow);
    const extended = row.amount_contract_version === 2;
    const [job] = await bigquery.createQueryJob({
      query: `UPDATE ${financeTableRef('income')}
        SET DATE=@date, DESIGNATION=@description, MONTANT_SAISI=@montant_origine,
            DEVISE_SAISIE=@devise_origine, MONTANT_CHF=@montant_chf, MONTANT_CFA=@montant_cfa,
            MODE_ENCAISSEMENT=@type, NATURE_RECETTE=@categorie,
            MODE_TAUX=${extended ? "'Montants source documentes'" : "IF(@taux_fx_reference > 0,'Reference et applique distincts','Applique communique')"},
            PERIODE_REF=IF(@taux_fx_reference > 0,CAST(DATE(@date) AS STRING),NULL),
            TAUX_REF_AUTO=NULLIF(@taux_fx_reference,0), TAUX_FX_SAISI=@taux_fx_applique,
            TAUX_FX_APPLIQUE=@taux_fx_applique,
            DEVISE_CIBLE=${extended ? "IF(@taux_fx_applique IS NULL,NULL,IF(@devise_origine='CHF','CFA','CHF'))" : "IF(@devise_origine='CHF','CFA','CHF')"}, DEPARTEMENT=@departement,
            PHASE=@phase_projet, TEAM=@team, AGENT=@agent, PAYS=@pays,
            COMMENTAIRE=@commentaire, \`Année\`=@annee
            ${extended ? ',AMOUNT_CONTRACT_VERSION=@amount_contract_version,CONVERSION_SOURCE=@conversion_source' : ''}
            WHERE ID_RECETTE=@id ${incomeAmountsReady ? (extended ? 'AND AMOUNT_CONTRACT_VERSION = 2' : 'AND AMOUNT_CONTRACT_VERSION IS NULL') : ''}`,
      ...(extended ? incomeQueryParams(row) : { params: row }), location: financeSources.location || DATASET_LOCATION
    });
    await job.getQueryResults();
    const [metadata] = await job.getMetadata();
    if (Number(metadata?.statistics?.query?.numDmlAffectedRows) !== 1) throw new Error('Income update not confirmed; reload the register');
    res.json({ success: true, data: row, warnings });
  } catch (error) {
    console.error('Update Income Error:', error.message);
    res.status(400).json({ success: false, error: error.message });
  }
});

app.delete('/api/finance/income/:id', requireFinanceWrite, requireResolvedFinanceSources, async (req, res) => {
  try {
    const id = String(req.params.id || '');
    await bigquery.query({ query: `DELETE FROM ${financeTableRef('income')} WHERE ID_RECETTE=@id`, params: { id }, location: financeSources.location || DATASET_LOCATION });
    res.json({ success: true, id });
  } catch (error) {
    console.error('Delete Income Error:', error.message);
    res.status(400).json({ success: false, error: error.message });
  }
});

// ============================================================================
// API ROUTES - FINANCE IMMOBILIERE
// ============================================================================

app.get('/api/finance/real-estate', requireFinanceRealEstateRead, async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 200, 500);
    const offset = parseInt(req.query.offset, 10) || 0;
    const transactionsQuery = `
      SELECT
        source_id,
        date_operation,
        designation,
        montant_chf,
        montant_cfa,
        taux_fx,
        part_cheikh_chf,
        remboursement_cheikh_chf,
        type_operation,
        perimetre,
        categorie,
        projet,
        document_ref,
        statut,
        date_operation > CURRENT_DATE() AS est_planifie,
        agent,
        team,
        departement,
        phase_projet,
        source_file,
        source_row,
        enrichi_genspark
      FROM \`${PROJECT_ID}.${DATASET_ID}.fin_immo_propres\`
      ORDER BY date_operation ASC, source_row ASC
      LIMIT ${limit} OFFSET ${offset}
    `;
    const summaryQuery = `
      SELECT *
      FROM \`${PROJECT_ID}.${DATASET_ID}.fin_immo_synthese\`
      LIMIT 1
    `;
    const options = { location: DATASET_LOCATION };
    const [[transactions], [summaryRows]] = await Promise.all([
      bigquery.query({ ...options, query: transactionsQuery }),
      bigquery.query({ ...options, query: summaryQuery })
    ]);

    res.json({
      success: true,
      data: transactions,
      summary: summaryRows[0] || {},
      count: transactions.length,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('Real Estate Finance Error:', error.message);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

const normalizeRealEstatePayload = (body, sourceId) => {
  const numberValue = (value) => {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? parsed : 0;
  };
  const dateOperation = String(body.date_operation || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateOperation) || !String(body.designation || '').trim()) {
    throw new Error('La date et la designation sont obligatoires.');
  }
  return {
    source_id: sourceId,
    date_operation: dateOperation,
    designation: String(body.designation).trim(),
    montant_chf: numberValue(body.montant_chf),
    montant_cfa: numberValue(body.montant_cfa),
    taux_fx: numberValue(body.taux_fx),
    part_cheikh_chf: numberValue(body.part_cheikh_chf),
    remboursement_cheikh_chf: numberValue(body.remboursement_cheikh_chf),
    type_operation: String(body.type_operation || 'Avance'),
    perimetre: String(body.perimetre || 'Immobilier'),
    categorie: String(body.categorie || 'Autre'),
    projet: String(body.projet || 'Terrain Lac Rose'),
    document_ref: String(body.document_ref || ''),
    statut: String(body.statut || 'En cours'),
    est_planifie: dateOperation > new Date().toISOString().slice(0, 10),
    agent: String(body.agent || ''),
    team: String(body.team || ''),
    departement: String(body.departement || ''),
    phase_projet: String(body.phase_projet || ''),
    source_file: String(body.source_file || 'M3S App'),
    source_row: Number.isFinite(Number(body.source_row)) ? Number(body.source_row) : null,
    enrichi_genspark: Boolean(body.enrichi_genspark)
  };
};

app.post('/api/finance/real-estate', requireFinanceRealEstateWrite, async (req, res) => {
  try {
    const sourceId = `IMM-APP-${Date.now()}`;
    const normalizedRow = normalizeRealEstatePayload(req.body, sourceId);
    const { row, warnings } = await applyTeamAgentContract(normalizedRow);
    const params = { ...row };
    delete params.source_row;
    const query = `
      INSERT INTO \`${PROJECT_ID}.${DATASET_ID}.fin_immo_propres\` (
        source_id, date_operation, designation, montant_chf, montant_cfa, taux_fx,
        part_cheikh_chf, remboursement_cheikh_chf, type_operation, perimetre,
        categorie, projet, document_ref, statut, est_planifie, agent, team,
        departement, phase_projet, source_file, source_row, enrichi_genspark
      ) VALUES (
        @source_id, DATE(@date_operation), @designation, @montant_chf, @montant_cfa, NULLIF(@taux_fx, 0),
        @part_cheikh_chf, @remboursement_cheikh_chf, @type_operation, @perimetre,
        @categorie, @projet, @document_ref, @statut, @est_planifie, @agent, @team,
        @departement, @phase_projet, @source_file, NULL, @enrichi_genspark
      )
    `;
    await bigquery.query({ query, params, location: DATASET_LOCATION });
    res.status(201).json({ success: true, data: row, warnings });
  } catch (error) {
    console.error('Create Real Estate Finance Error:', error.message);
    res.status(400).json({ success: false, error: error.message });
  }
});

app.put('/api/finance/real-estate/:id', requireFinanceRealEstateWrite, async (req, res) => {
  try {
    const sourceId = String(req.params.id || '');
    const normalizedRow = normalizeRealEstatePayload(req.body, sourceId);
    const { row, warnings } = await applyTeamAgentContract(normalizedRow);
    const params = { ...row };
    delete params.source_row;
    const query = `
      UPDATE \`${PROJECT_ID}.${DATASET_ID}.fin_immo_propres\`
      SET
        date_operation = DATE(@date_operation),
        designation = @designation,
        montant_chf = @montant_chf,
        montant_cfa = @montant_cfa,
        taux_fx = NULLIF(@taux_fx, 0),
        part_cheikh_chf = @part_cheikh_chf,
        remboursement_cheikh_chf = @remboursement_cheikh_chf,
        type_operation = @type_operation,
        perimetre = @perimetre,
        categorie = @categorie,
        projet = @projet,
        document_ref = @document_ref,
        statut = @statut,
        est_planifie = @est_planifie,
        agent = @agent,
        team = @team,
        departement = @departement,
        phase_projet = @phase_projet,
        source_file = @source_file,
        enrichi_genspark = @enrichi_genspark
      WHERE source_id = @source_id
    `;
    await bigquery.query({ query, params, location: DATASET_LOCATION });
    res.json({ success: true, data: row, warnings });
  } catch (error) {
    console.error('Update Real Estate Finance Error:', error.message);
    res.status(400).json({ success: false, error: error.message });
  }
});

app.delete('/api/finance/real-estate/:id', requireFinanceRealEstateWrite, async (req, res) => {
  try {
    const sourceId = String(req.params.id || '');
    await bigquery.query({
      query: `DELETE FROM \`${PROJECT_ID}.${DATASET_ID}.fin_immo_propres\` WHERE source_id = @source_id`,
      params: { source_id: sourceId },
      location: DATASET_LOCATION
    });
    res.json({ success: true, source_id: sourceId });
  } catch (error) {
    console.error('Delete Real Estate Finance Error:', error.message);
    res.status(400).json({ success: false, error: error.message });
  }
});

// ============================================================================
// API ROUTES - FINANCE DASHBOARD
// ============================================================================

app.get('/api/finance/dashboard', requireFinanceRead, requireResolvedFinanceSources, async (req, res) => {
  try {
    const query = `
      SELECT
        (SELECT COUNT(*) FROM ${financeTableRef('income')} WHERE ${nonSocialIncomeWhere}) as total_income_count,
        (SELECT SUM(MONTANT_CHF) FROM ${financeTableRef('income')} WHERE ${nonSocialIncomeWhere}) as total_income,
        (SELECT SUM(MONTANT_CFA) FROM ${financeTableRef('income')} WHERE ${nonSocialIncomeWhere}) as total_income_cfa,
        (SELECT COUNTIF(MONTANT_CHF IS NULL) FROM ${financeTableRef('income')} WHERE ${nonSocialIncomeWhere}) as income_missing_chf,
        (SELECT COUNTIF(MONTANT_CFA IS NULL) FROM ${financeTableRef('income')} WHERE ${nonSocialIncomeWhere}) as income_missing_cfa,
        (SELECT COUNT(*) FROM ${financeTableRef('expenses')}) as total_expense_count,
        (SELECT SUM(CHF) FROM ${financeTableRef('expenses')}) as total_expenses,
        (SELECT SUM(CFA) FROM ${financeTableRef('expenses')}) as total_expenses_cfa,
        (SELECT COUNTIF(CHF IS NULL) FROM ${financeTableRef('expenses')}) as expenses_missing_chf,
        (SELECT COUNTIF(CFA IS NULL) FROM ${financeTableRef('expenses')}) as expenses_missing_cfa
    `;

    const options = financeQueryOptions(query);
    const [rows] = await bigquery.query(options);

    res.json({
      success: true,
      data: maskIncompleteIncomeTotals(maskIncompleteExpenseTotals(rows[0] || {})),
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('Dashboard Error:', error.message);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// ============================================================================
// API ROUTES - DOCUMENTS (GED)
// ============================================================================

app.get('/api/documents', async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 100;
    const offset = parseInt(req.query.offset) || 0;

    const preferredQuery = `
      SELECT
        source_id as id,
        source_id,
        nom_document as name,
        nom_document,
        type_document as type,
        type_document,
        categorie as folder,
        categorie,
        proprietaire,
        date_document,
        statut,
        lien,
        taille_ko,
        tags,
        description
      FROM \`${PROJECT_ID}.${DATASET_ID}.documents_propres\`
      ORDER BY source_id
      LIMIT ${limit} OFFSET ${offset}
    `;

    const fallbackQuery = `
      SELECT
        string_field_0 as id,
        string_field_1 as name,
        string_field_2 as type,
        string_field_3 as folder
      FROM \`${PROJECT_ID}.${DATASET_ID}.documents_inventory\`
      WHERE string_field_0 IS NOT NULL
        AND TRIM(string_field_0) != ''
        AND string_field_0 != 'DOC_ID'
      ORDER BY string_field_0
      LIMIT ${limit} OFFSET ${offset}
    `;

    const [rows] = await runQueryWithFallback({
      preferredQuery,
      fallbackQuery,
      label: 'Documents'
    });

    console.log(`✅ Documents returned: ${rows.length} rows`);

    res.json({
      success: true,
      data: rows,
      count: rows.length,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('Documents Error:', error.message);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

app.get('/api/documents/count', async (req, res) => {
  try {
    const preferredQuery = `
      SELECT COUNT(*) as total
      FROM \`${PROJECT_ID}.${DATASET_ID}.documents_propres\`
    `;

    const fallbackQuery = `
      SELECT COUNT(*) as total
      FROM \`${PROJECT_ID}.${DATASET_ID}.documents_inventory\`
      WHERE string_field_0 IS NOT NULL
        AND TRIM(string_field_0) != ''
        AND string_field_0 != 'DOC_ID'
    `;
    const [rows] = await runQueryWithFallback({
      preferredQuery,
      fallbackQuery,
      label: 'Documents count'
    });

    res.json({
      success: true,
      total: rows[0]?.total || 0,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// ============================================================================
// API ROUTES - INVENTORY (PRODUCTION)
// ============================================================================

app.get('/api/inventory', async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 100;
    const offset = parseInt(req.query.offset) || 0;

    const preferredQuery = `
      SELECT
        source_id as id,
        source_id,
        source_id as ref,
        article as name,
        article,
        categorie,
        sous_categorie,
        fournisseur,
        quantite as quantity,
        quantite,
        unite,
        achat_chf,
        achat_cfa,
        valeur_chf as price,
        valeur_chf,
        valeur_cfa,
        localisation,
        statut as status,
        statut,
        bu,
        commentaires
      FROM \`${PROJECT_ID}.${DATASET_ID}.stocks_actifs_propres\`
      ORDER BY source_id
      LIMIT ${limit} OFFSET ${offset}
    `;

    const fallbackQuery = `
      SELECT
        string_field_0 as id,
        string_field_1 as ref,
        string_field_2 as name,
        SAFE_CAST(string_field_3 AS FLOAT64) as quantity,
        SAFE_CAST(string_field_4 AS FLOAT64) as price,
        'active' as status
      FROM \`${PROJECT_ID}.${DATASET_ID}.inventory\`
      WHERE string_field_0 IS NOT NULL
        AND TRIM(string_field_0) != ''
        AND string_field_0 != 'ID'
      ORDER BY string_field_0
      LIMIT ${limit} OFFSET ${offset}
    `;

    const [rows] = await runQueryWithFallback({
      preferredQuery,
      fallbackQuery,
      label: 'Inventory'
    });

    res.json({
      success: true,
      data: rows,
      count: rows.length,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

app.get('/api/inventory/count', async (req, res) => {
  try {
    const preferredQuery = `
      SELECT COUNT(*) as total
      FROM \`${PROJECT_ID}.${DATASET_ID}.stocks_actifs_propres\`
    `;

    const fallbackQuery = `
      SELECT COUNT(*) as total
      FROM \`${PROJECT_ID}.${DATASET_ID}.inventory\`
      WHERE string_field_0 IS NOT NULL
        AND TRIM(string_field_0) != ''
        AND string_field_0 != 'ID'
    `;
    const [rows] = await runQueryWithFallback({
      preferredQuery,
      fallbackQuery,
      label: 'Inventory count'
    });

    res.json({
      success: true,
      total: rows[0]?.total || 0,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

const normalizeInventoryPayload = (body, sourceId) => {
  const article = String(body.article || body.name || '').trim();
  const categorie = String(body.categorie || '').trim();
  const quantite = numberOrZero(body.quantite ?? body.quantity);
  const achatChf = numberOrZero(body.achat_chf);
  const achatCfa = numberOrZero(body.achat_cfa);
  const valeurChf = numberOrZero(body.valeur_chf ?? body.price);
  const valeurCfa = numberOrZero(body.valeur_cfa);

  if (!article || !categorie) {
    throw new Error("L'article et la categorie sont obligatoires.");
  }
  if (quantite < 0 || achatChf < 0 || achatCfa < 0 || valeurChf < 0 || valeurCfa < 0) {
    throw new Error('Les quantites et montants ne peuvent pas etre negatifs.');
  }

  return {
    source_id: sourceId,
    article,
    categorie,
    sous_categorie: String(body.sous_categorie || '').trim(),
    fournisseur: String(body.fournisseur || '').trim(),
    quantite,
    unite: String(body.unite || '').trim(),
    achat_chf: achatChf,
    achat_cfa: achatCfa,
    valeur_chf: valeurChf,
    valeur_cfa: valeurCfa,
    localisation: String(body.localisation || '').trim(),
    statut: String(body.statut || body.status || 'Neuf').trim(),
    bu: String(body.bu || '').trim(),
    commentaires: String(body.commentaires || body.commentaire || '').trim(),
    source_file: String(body.source_file || 'M3S App').trim()
  };
};

app.post('/api/inventory', async (req, res) => {
  try {
    const row = normalizeInventoryPayload(req.body, `ART-APP-${Date.now()}`);
    await bigquery.query({
      query: `
        INSERT INTO \`${PROJECT_ID}.${DATASET_ID}.stocks_actifs_propres\` (
          source_id, article, categorie, sous_categorie, fournisseur, quantite, unite,
          achat_chf, achat_cfa, valeur_chf, valeur_cfa, localisation, statut, bu,
          commentaires, source_file
        ) VALUES (
          @source_id, @article, @categorie, @sous_categorie, @fournisseur, @quantite, @unite,
          @achat_chf, @achat_cfa, @valeur_chf, @valeur_cfa, @localisation, @statut, @bu,
          @commentaires, @source_file
        )
      `,
      params: row,
      location: DATASET_LOCATION
    });
    res.status(201).json({ success: true, data: row });
  } catch (error) {
    console.error('Create Inventory Error:', error.message);
    res.status(400).json({ success: false, error: error.message });
  }
});

app.put('/api/inventory/:id', async (req, res) => {
  try {
    const row = normalizeInventoryPayload(req.body, String(req.params.id || ''));
    await bigquery.query({
      query: `
        UPDATE \`${PROJECT_ID}.${DATASET_ID}.stocks_actifs_propres\`
        SET article=@article, categorie=@categorie, sous_categorie=@sous_categorie,
            fournisseur=@fournisseur, quantite=@quantite, unite=@unite,
            achat_chf=@achat_chf, achat_cfa=@achat_cfa, valeur_chf=@valeur_chf,
            valeur_cfa=@valeur_cfa, localisation=@localisation, statut=@statut,
            bu=@bu, commentaires=@commentaires, source_file=@source_file
        WHERE source_id=@source_id
      `,
      params: row,
      location: DATASET_LOCATION
    });
    res.json({ success: true, data: row });
  } catch (error) {
    console.error('Update Inventory Error:', error.message);
    res.status(400).json({ success: false, error: error.message });
  }
});

app.delete('/api/inventory/:id', async (req, res) => {
  try {
    const sourceId = String(req.params.id || '');
    await bigquery.query({
      query: `DELETE FROM \`${PROJECT_ID}.${DATASET_ID}.stocks_actifs_propres\` WHERE source_id=@source_id`,
      params: { source_id: sourceId },
      location: DATASET_LOCATION
    });
    res.json({ success: true, source_id: sourceId });
  } catch (error) {
    console.error('Delete Inventory Error:', error.message);
    res.status(400).json({ success: false, error: error.message });
  }
});

// ============================================================================
// API ROUTES - TASKS (CRM)
// ============================================================================

app.get('/api/tasks/access', authenticateRequest, taskRegistryHandlers.access);
app.get('/api/tasks/references', authenticateRequest, taskRegistryHandlers.references);
app.get('/api/tasks/count', authenticateRequest, taskRegistryHandlers.count);
app.get('/api/tasks/mine', authenticateRequest, taskRegistryHandlers.mine);
app.get('/api/tasks', authenticateRequest, taskRegistryHandlers.list);
app.post('/api/tasks', authenticateRequest, taskRegistryHandlers.create);
app.put('/api/tasks/:id', authenticateRequest, taskRegistryHandlers.update);

// ============================================================================
// API ROUTES - USERS (RH)
// ============================================================================

app.get('/api/auth/accounts/count', (req, res) => {
  const total = countConfiguredAccounts();

  res.json({
    success: true,
    total,
    timestamp: new Date().toISOString()
  });
});

app.get('/api/users', async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 100;
    const offset = parseInt(req.query.offset) || 0;

    const query = `
      SELECT
        \`Identifiant\` as id,
        COALESCE(
          NULLIF(TRIM(CONCAT(COALESCE(\`Prénom\`, ''), ' ', COALESCE(\`Nom\`, ''))), ''),
          \`Identifiant\`
        ) as name,
        \`Email Pro\` as email,
        \`Tel\` as phone,
        \`Poste\` as position,
        \`Team\` as department,
        'Actif' as status,
        CASE
          WHEN LOWER(\`Identifiant\`) IN ('chantal', 'cheikh') THEN 'Fondateur'
          ELSE 'Associé'
        END as member_type,
        \`Profil\` as role,
        \`role_actual\` as access_role,
        \`Prénom\` as prenom,
        \`Nom\` as nom,
        \`Email Pro\` as email_pro,
        \`Email Perso\` as email_perso,
        \`Tel\` as telephone,
        \`Poste\` as poste,
        \`Team\` as departement,
        \`Matricule\` as matricule,
        \`Profil\` as profil,
        CASE
          WHEN LOWER(\`Identifiant\`) IN ('chantal', 'cheikh') THEN 'Fondateur'
          ELSE 'Associé'
        END as type_membre,
        true as active
      FROM \`${PROJECT_ID}.${DATASET_ID}.users\`
      ORDER BY \`Nom\`
      LIMIT ${limit} OFFSET ${offset}
    `;

    const options = { query, location: DATASET_LOCATION };
    const [rows] = await bigquery.query(options);

    res.json({
      success: true,
      data: rows,
      count: rows.length,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

app.get('/api/members-directory', createMembersDirectoryHandler({
  enabled: RH001_MEMBERS_DIRECTORY_ENABLED,
  allowedRoles: RH001_MEMBERS_DIRECTORY_ALLOWED_ROLES,
  directoryPath: RH001_DIRECTORY_PATH
}));

// ============================================================================
// API ROUTES - FX RATES
// ============================================================================

app.get('/api/fx-rates', async (req, res) => {
  try {
    const limit = parseInt(req.query.limit) || 100;

    const preferredHistoryQuery = `
      SELECT
        source_id,
        devise_base as source_currency,
        devise_cible as target_currency,
        taux as rate,
        date_taux as date_updated,
        devise_base,
        devise_cible,
        taux,
        date_taux,
        source_taux,
        commentaire
      FROM \`${PROJECT_ID}.${DATASET_ID}.taux_fx_historiques_propres\`
      ORDER BY date_taux DESC, devise_base, devise_cible
      LIMIT ${limit}
    `;

    const fallbackHistoryQuery = `
      SELECT
        string_field_0 as source_currency,
        string_field_1 as target_currency,
        SAFE_CAST(string_field_2 AS FLOAT64) as rate,
        string_field_3 as date_updated,
        string_field_0 as devise_base,
        string_field_1 as devise_cible,
        SAFE_CAST(string_field_2 AS FLOAT64) as taux,
        string_field_3 as date_taux
      FROM \`${PROJECT_ID}.${DATASET_ID}.fx_rates\`
      WHERE string_field_0 IS NOT NULL
        AND TRIM(string_field_0) != ''
        AND string_field_0 != 'SOURCE'
      ORDER BY string_field_3 DESC
      LIMIT ${limit}
    `;

    const [rows] = await runQueryWithFallback({
      preferredQuery: preferredHistoryQuery,
      fallbackQuery: fallbackHistoryQuery,
      label: 'FX rates'
    });

    let tauxDuJour = {};
    let tauxDuJourDetails = {};
    try {
      const [currentRows] = await bigquery.query({
        query: `
          SELECT
            devise_base,
            devise_cible,
            taux,
            date_taux,
            source_taux
          FROM \`${PROJECT_ID}.${DATASET_ID}.taux_fx_du_jour\`
        `,
        location: DATASET_LOCATION
      });

      tauxDuJour = currentRows.reduce((acc, row) => {
        acc[`${row.devise_base}_${row.devise_cible}`] = row.taux;
        return acc;
      }, {});
      tauxDuJourDetails = buildFxRateMetadata(currentRows, 'current_view');
    } catch (error) {
      if (!isMissingBigQueryTable(error)) {
        throw error;
      }

      tauxDuJour = rows.reduce((acc, row) => {
        const key = `${row.devise_base || row.source_currency}_${row.devise_cible || row.target_currency}`;
        if (!acc[key]) {
          acc[key] = row.taux || row.rate;
        }
        return acc;
      }, {});
      tauxDuJourDetails = buildFxRateMetadata(rows, 'history_fallback');
    }

    res.json({
      success: true,
      data: rows,
      count: rows.length,
      taux_du_jour: tauxDuJour,
      taux_du_jour_details: tauxDuJourDetails,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// ============================================================================
// API ROUTES - REFERENTIELS
// ============================================================================

app.get('/api/referentiels/offres-digitales', async (req, res) => {
  try {
    const taxonomy = await readOfferTaxonomy();
    const items = Array.isArray(taxonomy.items) ? taxonomy.items : [];

    res.json({
      success: true,
      version: taxonomy.version,
      validated_at: taxonomy.validated_at,
      items,
      count: items.length,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('Offer taxonomy Error:', error.message);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

app.get('/api/referentiels/offres-digitales/:type', async (req, res) => {
  try {
    const requestedType = String(req.params.type || '').trim().toUpperCase();
    const taxonomy = await readOfferTaxonomy();
    const item = findOfferTaxonomyItem(taxonomy, requestedType);

    if (!item) {
      return res.status(404).json({
        success: false,
        error: "Type d'offre inconnu"
      });
    }

    res.json({
      success: true,
      type: requestedType,
      normalized_type: item.code,
      item,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('Offer taxonomy detail Error:', error.message);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// ============================================================================
// API ROUTES - INFO
// ============================================================================

app.get('/api/info', (req, res) => {
  res.json({
    service: 'M3S Backend API',
    version: '2.0',
    endpoints: {
      auth: [
        'POST /api/auth/login',
        'GET /api/auth/accounts/count'
      ],
      finance: [
        'GET /api/finance/expenses?limit=100&offset=0',
        'GET /api/finance/income?limit=100&offset=0',
        'GET /api/finance/social?limit=100&offset=0',
        'GET /api/finance/dashboard',
        'GET /api/suppliers/count',
        'GET /api/beneficiaries/count',
        'GET /api/donors/count'
      ],
      documents: [
        'GET /api/documents?limit=100&offset=0',
        'GET /api/documents/count'
      ],
      inventory: [
        'GET /api/inventory?limit=100&offset=0',
        'GET /api/inventory/count'
      ],
      tasks: [
        'GET /api/tasks?limit=100&offset=0',
        'GET /api/tasks/count'
      ],
      users: [
        'GET /api/users?limit=100&offset=0'
      ],
      members_directory: RH001_MEMBERS_DIRECTORY_ENABLED
        ? ['GET /api/members-directory?limit=100&offset=0']
        : [],
      fx_rates: [
        'GET /api/fx-rates'
      ],
      intelligence: [
        'GET /api/intelligence/latest',
        'GET /api/intelligence/latest/html',
        'GET /api/intelligence/latest/pdf',
        'GET /api/intelligence/latest/reference'
      ],
      boussole: [
        'GET /api/boussole/latest/html'
      ],
      administration: [
        'GET /api/administration/resources',
        'POST /api/administration/resources',
        'PUT /api/administration/resources/:id',
        'DELETE /api/administration/resources/:id',
        'GET /api/administration/correspondence',
        'POST /api/administration/correspondence',
        'PUT /api/administration/correspondence/:id',
        'DELETE /api/administration/correspondence/:id'
      ],
      health: [
        'GET /api/health'
      ]
    },
    timestamp: new Date().toISOString()
  });
});

app.use(createCorsErrorHandler());

// ============================================================================
// START SERVER
// ============================================================================

const startServer = async () => {
  assertProductionAuthConfiguration(process.env, getConfiguredUsers(), AUTH_KEY_PROVIDER);
  if (budgetStorage.enabled) {
    await assertBudgetDatasetPolicy({ bigquery, storage: budgetStorage, env: process.env });
  }

  try {
    const resolvedSources = await resolveFinanceSources({
      bigquery,
      datasetId: DATASET_ID
    });
    financeSources = {
      ...resolvedSources,
      resolved: true
    };
    const [expenseMetadata] = await bigquery.dataset(DATASET_ID).table(financeSources.expenses).getMetadata();
    expenseAmountsReady = supportsExpenseAmounts(expenseMetadata.schema?.fields || []);
    const [incomeMetadata] = await bigquery.dataset(DATASET_ID).table(financeSources.income).getMetadata();
    incomeAmountsReady = supportsIncomeAmounts(incomeMetadata.schema?.fields || []);
    console.log(
      `Finance sources ready: income=${financeSources.income}, expenses=${financeSources.expenses}, location=${financeSources.location || DATASET_LOCATION}`
    );
  } catch (error) {
    financeSources = {
      ...financeSources,
      resolved: false,
      errorCode: error.code || 'FINANCE_SOURCE_RESOLUTION_FAILED'
    };
    console.error('Finance source resolution warning:', error.message);
  }

  const server = app.listen(PORT, () => {
    // Preview also has an environment called production. Pin the actual web service.
    if (runDecisionBackup && process.env.RAILWAY_ENVIRONMENT_NAME === 'production' &&
        require('./gedPrivatePolicy').digest(process.env.RAILWAY_PROJECT_ID + '/' + process.env.RAILWAY_SERVICE_ID) ===
          '193282d45a1acbcd54fb48cfca05bc754fc6780fa1db845ee2b0793dd1ad4686') {
      require('./financeDecisionBackup').scheduleDecisionBackup(runDecisionBackup,
        state => console.log('CB2_DECISION_BACKUP', JSON.stringify(state)));
      const control = require('./financeDecisionCheck');
      control.scheduleCheck(checkDecisionBackup, result => control.publishStatus(bigquery, result),
        state => console.log('CB2_CHECK_18', JSON.stringify(state)));
    }
    if (inspectPaymentSources) {
      inspectPaymentSources()
        .then(state => console.log('CB2_READ_ONLY', JSON.stringify(state)))
        .catch(() => console.warn('CB2_READ_ONLY unavailable'));
    }
  console.log(`
╔════════════════════════════════════════════════════════════════╗
║  🚀 M3S BACKEND API - FIXED & RUNNING                         ║
║  URL: http://localhost:3001                                 ║
║  BigQuery: ${PROJECT_ID}.${DATASET_ID}                       ║
║  Environment: development                                   ║
╚════════════════════════════════════════════════════════════════╝

✅ API IS RUNNING!

📊 Ready Endpoints:
  ✓ GET /api/finance/expenses
  ✓ GET /api/finance/income
  ✓ GET /api/documents
  ✓ GET /api/inventory
  ✓ GET /api/tasks
  ✓ GET /api/users
  ✓ GET /api/fx-rates
  ✓ GET /api/health
  ✓ GET /api/info

🌐 Test: curl http://localhost:3001/api/health
  `);
  });
  const stop = () => {
    server.close(async () => {
      await Promise.allSettled([productionServiceHost.close(), rhReturnHost.close(), rhDocumentHost.close(), rhReadHost.close()]);
      process.exit(0);
    });
    server.closeIdleConnections();
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
};

startServer();

