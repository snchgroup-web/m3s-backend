const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const {
  BOUSSOLE_ARTIFACT_PATH,
  createBoussoleArtifactHandler,
  loadBoussoleArtifact
} = require('../boussoleArtifact');

test('loads the trilingual Boussole from a server-side artifact', async () => {
  const content = await loadBoussoleArtifact();

  assert.equal(path.extname(BOUSSOLE_ARTIFACT_PATH), '.html');
  assert.match(content, /<html[\s>]/i);
  assert.match(content, /data-lang="FR"/);
  assert.match(content, /data-lang="DE"/);
  assert.match(content, /data-lang="EN"/);
});

test('renders section and language changes without depending on blob hash navigation', async () => {
  const content = await loadBoussoleArtifact();

  assert.match(content, /nextHash=`#\$\{nextLang\.toLowerCase\(\)\}\/\$\{nextSection\}`/);
  assert.match(content, /lang=nextLang;current=nextSection;\$\('search'\)\.value='';render\(\)/);
  assert.match(content, /\$\('page-'\+current\)\.focus\(\);window\.scrollTo\(0,0\)/);
  assert.match(content, /try\{if\(location\.hash!==nextHash\)history\.pushState\(null,'',nextHash\)\}catch\(_\)\{\}/);
  assert.match(content, /window\.addEventListener\('hashchange',route\)/);
});

test('V3.4 fallback summary matches its dated source while old sections remain dated archives', async () => {
  const content = await loadBoussoleArtifact();
  const data = JSON.parse(content.match(/<script id="data" type="application\/json">([\s\S]*?)<\/script>/)[1]);
  const current = require('../artifacts/programDeliveryCurrentStatus.json');
  assert.equal(data.version, '3.4');
  assert.equal(data.date, current.snapshotDate);
  assert.deepEqual(data.sections.find(section => section.id === current.id), current);
  assert.equal(data.sections.filter(section => section.id === current.id).length, 1);
  for (const lang of ['FR','DE','EN']) {
    assert.equal(data.ui[lang].factBody[0], current.intro[lang]);
    assert.equal(data.ui[lang].factBody[1], current.summary[lang]);
    assert.equal(data.ui[lang].factBody[2], current.nextStep[lang]);
  }
  assert.match(data.sections[0].blocks[0].title.FR, /13 septembre/);
  assert.doesNotMatch(JSON.stringify(current), /oobCode|AIza|BEGIN PRIVATE|8407|4673/);
});

test('temporarily clears an active search for native printing and restores it afterwards', async () => {
  const content = await loadBoussoleArtifact();

  assert.match(content, /if\(printedSearch===null\)printedSearch=\$\('search'\)\.value;\$\('search'\)\.value='';search\(\)/);
  assert.match(content, /\$\('search'\)\.value=printedSearch;printedSearch=null;search\(\)/);
  assert.match(content, /\$\('print'\)\.onclick=\(\)=>window\.print\(\)/);
});

test('rejects an invalid Boussole artifact', async () => {
  await assert.rejects(
    loadBoussoleArtifact(async () => '<html><body>Other document</body></html>'),
    { code: 'BOUSSOLE_ARTIFACT_INVALID' }
  );
});

test('serves the artifact with private no-store response headers', async () => {
  const response = {
    body: null,
    headers: {},
    selectedType: null,
    send(content) { this.body = content; return this; },
    set(name, value) { this.headers[name] = value; return this; },
    type(value) { this.selectedType = value; return this; }
  };
  const handler = createBoussoleArtifactHandler({
    loadArtifact: async () => '<html><body>Boussole</body></html>'
  });

  await handler({}, response);

  assert.equal(response.selectedType, 'html');
  assert.equal(response.headers['Cache-Control'], 'private, no-store');
  assert.equal(response.headers['X-Content-Type-Options'], 'nosniff');
  assert.equal(response.body, '<html><body>Boussole</body></html>');
});

test('the HTTP route always requires authentication and forbids caching', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

  assert.match(
    server,
    /app\.get\('\/api\/boussole\/latest\/html', authenticateRequest, createBoussoleArtifactHandler\(\{/
  );
});

test('mobile navigation stays sticky without changing desktop or print navigation', async () => {
  const content = await loadBoussoleArtifact();
  const css = content.match(/<style id="mobile-navigation">([\s\S]*?)<\/style>/)[1];
  assert.match(css, /@media screen and \(max-width:700px\)/);
  assert.match(css, /aside\{position:sticky;top:0;bottom:auto;z-index:5;overflow:visible/);
  assert.match(content, /applyTheme\(\);search\(\);revealActiveNavigation\(\);/);
});

test('desktop language and theme header remains sticky without overriding mobile or print', async () => {
  const content = await loadBoussoleArtifact();
  const css = content.match(/<style id="mobile-navigation">([\s\S]*?)<\/style>/)[1];
  assert.match(css, /@media screen and \(min-width:701px\)\{\s*body>header\{position:sticky;top:0;z-index:5\}/);
});

test('active mobile tab is centred horizontally on render or resize without scrolling the page', async () => {
  const content = await loadBoussoleArtifact();
  const script = content.match(/<script id="mobile-navigation-script">([\s\S]*?)<\/script>/)[1];
  let mobile = true;
  let active = { getBoundingClientRect: () => ({ left: 1100, width: 180 }) };
  const moves = [];
  const listeners = {};
  const nav = {
    clientWidth: 340, scrollLeft: 0,
    getBoundingClientRect: () => ({ left: 16 }),
    querySelector: selector => { assert.equal(selector, '[aria-current="page"]'); return active; },
    scrollTo: options => moves.push(options.left)
  };
  const context = vm.createContext({
    window: { matchMedia: () => ({ matches: mobile }), addEventListener: (name, fn) => { listeners[name] = fn; } },
    document: { getElementById: id => { assert.equal(id, 'nav'); return nav; } }
  });
  vm.runInContext(script, context);
  context.revealActiveNavigation();
  assert.deepEqual(moves, [1004]);
  nav.scrollLeft = 1004;
  active = { getBoundingClientRect: () => ({ left: 96, width: 180 }) };
  listeners.resize();
  assert.deepEqual(moves, [1004, 1004]);
  mobile = false;
  listeners.resize();
  active = null;
  mobile = true;
  context.revealActiveNavigation();
  assert.equal(moves.length, 2);
});

const { createReleaseLoader, verifyRelease, release } = require('../boussoleRelease');

test('only the pinned HTML is accepted as V3.5', () => {
  assert.throws(() => verifyRelease(Buffer.from('<html>other content</html>')), /INTEGRITY_ERROR/);
  assert.throws(() => verifyRelease(null), /INTEGRITY_ERROR/);
  assert.match(release.name, /^referentiels\/boussole\/M3S_BOUSSOLE_TRILINGUE_V3_5_/);
});

test('concurrent reads share a verified document and a failed verification can be retried', async () => {
  let attempts = 0;
  const load = createReleaseLoader({
    read: async () => ++attempts,
    verify(value) {
      if (value === 1) throw new Error('invalid');
      return 'checked';
    }
  });
  await assert.rejects(load(), /invalid/);
  assert.deepEqual(await Promise.all([load(),load()]), ['checked','checked']);
  assert.equal(await load(), 'checked');
  assert.equal(attempts, 2);
});

test('authenticated route keeps private headers for both the release and its fallback', async () => {
  for (const available of [true, false]) {
    const headers = {};
    const response = {
      type() { return this; },
      set(k,v) { headers[k] = v; return this; },
      send(value) { return value; }
    };
    const errors = [];
    const handler = createBoussoleArtifactHandler({
      usePublished: true,
      readRelease: async () => {
        if (!available) throw new Error('private provider details');
        return 'v35';
      },
      loadArtifact: async () => 'v34',
      logError: code => errors.push(code)
    });
    assert.equal(await handler({}, response), available ? 'v35' : 'v34');
    assert.equal(headers['Cache-Control'], 'private, no-store');
    assert.equal(headers['X-Content-Type-Options'], 'nosniff');
    assert.ok(headers['Content-Disposition'].includes(available ? 'V3_5' : 'V3_4'));
    assert.equal(errors.includes('BOUSSOLE_V35_UNAVAILABLE_FALLBACK_V34'), !available);
    assert.ok(!errors.join('').includes('provider'));
  }
});
