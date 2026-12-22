'use strict';
// The site sends no Cache-Control header, so browsers keep scripts for days. The deployment therefore
// adds a hash to the address of the pages' scripts and styles, and uploads the pages last. Without
// that, a reload after a release runs the new page with the old scripts.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO = path.join(__dirname, '..');
const SCRIPTS = path.join(REPO, '.github', 'scripts');
const SITE = path.join(REPO, 'httpdocs');
const { versionAssets } = require(path.join(SCRIPTS, 'version-assets.js'));

const hash = text => crypto.createHash('sha256').update(text).digest('hex').slice(0, 10);

function folder(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'odsite-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
}

test('own scripts and styles get a hash of their content, everything else stays', (t) => {
  const root = folder(t, { 'js/a.js': 'a', 'tool/b.js': 'b', 'css/c.css': 'c' });
  const run = html => versionAssets(html, path.join(root, 'tool', 'index.html'), root);
  assert.equal(run('<script src="/js/a.js"></script>'), `<script src="/js/a.js?v=${hash('a')}"></script>`);
  assert.equal(run(`<script type="module" src='b.js?v=2'></script>`), `<script type="module" src='b.js?v=${hash('b')}'></script>`);
  assert.equal(run('<link rel="stylesheet" href="../css/c.css">'), `<link rel="stylesheet" href="../css/c.css?v=${hash('c')}">`);
  for (const same of [
    '<script src="https://example.org/js/a.js"></script>',
    '<script src="//example.org/js/a.js"></script>',
    '<script src="/js/missing.js"></script>',
    '<link rel="icon" href="/favicon.ico">',
    "installer.src = '/js/a.js';",
  ]) assert.equal(run(same), same);
});

test('every page: all its own scripts and styles get a hash, unless it looks one up by its address', () => {
  let versioned = 0;
  for (const name of fs.readdirSync(SITE, { recursive: true }).filter(n => n.endsWith('.html'))) {
    const page = path.join(SITE, name);
    const html = fs.readFileSync(page, 'utf8');
    const out = versionAssets(html, page, SITE);
    assert.equal(versionAssets(out, page, SITE), out, `${name}: a second run changes nothing`);
    for (const [, url] of out.matchAll(/<(?:script|link)\b[^>]*?\s(?:src|href)=["']([^"']+\.(?:js|css)(?:\?[^"']*)?)["']/g)) {
      const [address, query] = url.split('?');
      const file = address.startsWith('/') ? path.join(SITE, address) : path.resolve(path.dirname(page), address);
      if (/^(https?:)?\/\//.test(url) || !fs.existsSync(file)) continue;
      assert.equal(query, `v=${hash(fs.readFileSync(file))}`, `${name}: ${url}`);
      versioned++;
    }
    for (const [, url] of html.matchAll(/script\[src="([^"]+)"\]/g)) {
      assert.ok(!out.includes(`src="${url}?v=`), `${name} looks up ${url} by its exact address`);
    }
  }
  assert.ok(versioned > 100, `only ${versioned} addresses found`);
});

test('the deployment uploads the pages with hashes, after all other files', (t) => {
  const page = '<script src="/js/z.js"></script>\n';
  const repo = folder(t, {
    'httpdocs/index.html': page,
    'httpdocs/a/index.html': '<p>a</p>\n',
    'httpdocs/js/z.js': 'z',
    // Stands in for curl: there is no list of an earlier deployment, and every upload is noted.
    'bin/curl': '#!/usr/bin/env bash\nwhile [[ $# -gt 1 ]]; do [[ $1 == -T ]] && file=$2; shift; done\n'
      + '[[ -n ${file:-} ]] || exit 78\nprintf \'%s %s\\n\' "${1#ftp://example.org/}" "$(head -n 1 "$file")" >> "$UPLOADS"\n',
  });
  fs.chmodSync(path.join(repo, 'bin', 'curl'), 0o755);
  fs.cpSync(SCRIPTS, path.join(repo, '.github', 'scripts'), { recursive: true });
  const uploads = path.join(repo, 'uploads');
  const run = spawnSync('bash', [path.join(repo, '.github', 'scripts', 'deploy-ftp-curl.sh')], {
    encoding: 'utf8',
    env: { ...process.env, PATH: path.join(repo, 'bin') + path.delimiter + process.env.PATH, UPLOADS: uploads,
      FTP_SERVER: 'example.org', FTP_USERNAME: 'user', FTP_PASSWORD: 'test', FTP_REMOTE_DIR: 'httpdocs' },
  });
  assert.equal(run.status, 0, run.stderr);
  const lines = fs.readFileSync(uploads, 'utf8').trim().split('\n');
  assert.deepEqual(lines.slice(0, 3), [
    'httpdocs/js/z.js z',
    'httpdocs/a/index.html <p>a</p>',
    `httpdocs/index.html <script src="/js/z.js?v=${hash('z')}"></script>`,
  ]);
  assert.match(lines[3], /^\.opendisplay-deploy-manifest\.txt /);
  assert.equal(lines.length, 4);
  assert.equal(fs.readFileSync(path.join(repo, 'httpdocs', 'index.html'), 'utf8'), page, 'the checkout stays as it is');
});
