const { createHash } = require('node:crypto');

// The public repository only pins the approved release. The document and its
// offline history remain in private storage, outside the receipts namespace.
const release = Object.freeze({
  bucket: 'm3s-ged-prive-mon-projet-data-2sg',
  name: 'referentiels/boussole/M3S_BOUSSOLE_TRILINGUE_V3_5_2026-12-21.html',
  generation: '1797850891299474',
  sha256: 'edf2a49fd769329c9a843368e976cb4b15097da220105e3813a2dba0b3c9e729',
  filename: 'M3S_Boussole_V3_5.html'
});

function productionReader(credentials) {
  if (!credentials || credentials.client_email !== 'm3s-backend@mon-projet-data-2sg.iam.gserviceaccount.com') {
    throw new Error('BOUSSOLE_STORAGE_UNAVAILABLE');
  }
  const { Storage } = require('@google-cloud/storage');
  const storage = new Storage({
    credentials, projectId: 'mon-projet-data-2sg', timeout: 10000,
    retryOptions: { autoRetry: false, maxRetries: 0, totalTimeout: 15 }
  });
  return async () => {
    const file = storage.bucket(release.bucket).file(release.name, { generation: release.generation });
    const [bytes] = await file.download({ validation: 'crc32c' });
    return bytes;
  };
}

function verifyRelease(bytes) {
  if (!Buffer.isBuffer(bytes) || createHash('sha256').update(bytes).digest('hex') !== release.sha256) {
    throw new Error('BOUSSOLE_INTEGRITY_ERROR');
  }
  return bytes.toString('utf8');
}

// Share a single read across concurrent authenticated requests. A failed
// download is never cached. The HTTP response itself stays private, no-store.
function createReleaseLoader({ credentials, read, verify = verifyRelease, onReady = () => {} }) {
  let pending;
  const fetchRelease = async () => {
    const download = read || productionReader(credentials);
    const html = verify(await download());
    onReady();
    return html;
  };
  return () => {
    if (!pending) pending = fetchRelease().catch(error => {
      pending = undefined;
      throw error;
    });
    return pending;
  };
}

module.exports = { createReleaseLoader, release, verifyRelease };
