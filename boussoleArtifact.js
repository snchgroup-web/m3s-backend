const fs = require('fs/promises');
const path = require('path');
const { createReleaseLoader, release } = require('./boussoleRelease');

const BOUSSOLE_ARTIFACT_PATH = path.join(
  __dirname,
  'artifacts',
  'M3S_BOUSSOLE_TRILINGUE_V3_4_2026-10-03.html'
);

const loadBoussoleArtifact = async (readFile = fs.readFile) => {
  const content = await readFile(BOUSSOLE_ARTIFACT_PATH, 'utf8');
  if (!/<html[\s>]/i.test(content) || !content.includes('Boussole')) {
    const error = new Error('Boussole artifact is invalid');
    error.code = 'BOUSSOLE_ARTIFACT_INVALID';
    throw error;
  }
  return content;
};

const createBoussoleArtifactHandler = ({
  credentials,
  loadArtifact = loadBoussoleArtifact,
  usePublished = false,
  readRelease = createReleaseLoader({
    credentials,
    onReady: () => console.info('Boussole V3.5 verified and ready')
  }),
  logError = (message) => console.error('Boussole artifact error:', message)
} = {}) => {
  let retryAfter = 0;
  const published = async () => {
    if (!usePublished || Date.now() < retryAfter) return null;
    try {
      return await readRelease();
    } catch {
      retryAfter = Date.now() + 30000;
      logError('BOUSSOLE_V35_UNAVAILABLE_FALLBACK_V34');
      return null;
    }
  };
  // Confirm storage access at startup. No contents or session data are logged.
  if (usePublished) void published();
  return async (req, res) => {
    try {
      const current = await published();
      const content = current || await loadArtifact();
      const name = current ? release.filename : 'M3S_Boussole_V3_4.html';
      res
        .type('html')
        .set('Cache-Control', 'private, no-store')
        .set('Content-Disposition', `inline; filename="${name}"`)
        .set('X-Content-Type-Options', 'nosniff');
      return res.send(content);
    } catch {
      logError('BOUSSOLE_ARTIFACT_UNAVAILABLE');
      return res.status(500).json({ success: false, error: 'Boussole indisponible' });
    }
  };
};

module.exports = {
  BOUSSOLE_ARTIFACT_PATH,
  createBoussoleArtifactHandler,
  loadBoussoleArtifact
};
