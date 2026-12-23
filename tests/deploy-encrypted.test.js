// The deployment logs in to the web server once per file. Its password must not cross the internet in
// readable form: a server that offers no encryption gets no password, and nothing is uploaded.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const { execFileSync, spawn } = require('node:child_process');

const GITHUB = path.join(__dirname, '..', '.github');
const workflow = fs.readFileSync(path.join(GITHUB, 'workflows', 'deploy-ftp.yml'), 'utf8');

/** A server that knows FTP without encryption only. `told` is what it could read. */
async function plainFtp(t) {
  const told = [];
  const server = net.createServer(socket => {
    socket.on('error', () => {});
    socket.write('220 ready\r\n');
    let rest = '';
    socket.on('data', chunk => {
      const lines = (rest + chunk).split('\r\n');
      rest = lines.pop();
      for (const line of lines) {
        told.push(line);
        const answer = { USER: '331 password?', PASS: '230 welcome', PWD: '257 "/"', QUIT: '221 bye' }[line.split(' ')[0]];
        socket.write((answer || '502 not here') + '\r\n');
      }
    });
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  return { address: `127.0.0.1:${server.address().port}`, told };
}

/** A server that offers encryption, with a certificate for `name`. `told` is what it heard once the connection was encrypted. */
async function tlsFtp(t, dir, name) {
  const told = [], [key, cert] = ['key.pem', 'cert.pem'].map(file => path.join(dir, file));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2',
    '-subj', '/CN=' + name, '-addext', 'subjectAltName=DNS:' + name, '-keyout', key, '-out', cert], { stdio: 'ignore' });
  const options = { isServer: true, key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
  const server = net.createServer(socket => {
    socket.on('error', () => {});
    socket.write('220 ready\r\n');
    socket.once('data', () => {   // AUTH TLS
      socket.write('234 go on\r\n');
      const safe = new tls.TLSSocket(socket, options);
      safe.on('error', () => {});
      safe.on('data', chunk => {
        for (const line of String(chunk).split('\r\n').filter(Boolean)) {
          told.push(line);
          safe.write(({ USER: '331 password?', PASS: '230 welcome' }[line.split(' ')[0]] || '502 not here') + '\r\n');
        }
      });
    });
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  return { address: `localhost:${server.address().port}`, told, cert };
}

/** A copy of the repository with a small site. `curl` stands in for the real one, or passes on to it. */
function repo(t, curl) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oddeploy-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const file = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text, { mode: 0o755 });
  };
  fs.cpSync(path.join(GITHUB, 'scripts'), path.join(dir, '.github', 'scripts'), { recursive: true });
  file('httpdocs/index.html', '<p>new</p>\n');
  file('httpdocs/js/a.js', 'a\n');
  file('bin/curl', '#!/usr/bin/env bash\n' + curl);
  const run = (command, env) => new Promise(done => {
    const child = spawn('bash', ['-e', '-c', command], { cwd: dir, env: { ...process.env, FTP_USERNAME: 'user', FTP_PASSWORD: 'test', FTP_REMOTE_DIR: 'httpdocs',
      RUNNER_TEMP: dir, GITHUB_OUTPUT: path.join(dir, 'output'), PATH: path.join(dir, 'bin') + path.delimiter + process.env.PATH, ...env } });
    let text = '';
    for (const out of [child.stdout, child.stderr]) out.on('data', chunk => { text += chunk; });
    child.on('close', code => done({ code, text }));
  });
  return { dir, file, run };
}
/** The real curl, without the waits between its attempts. */
const REAL_CURL = 'PATH=${PATH#*:} exec curl "$@" --retry 0\n';

const neverTold = ({ told }) => {
  assert.deepEqual(told.filter(line => /^(USER|PASS)\b/.test(line)), [], 'the server could read the login');
  assert.ok(told.some(line => line.startsWith('AUTH ')), 'encryption was asked for');
};

for (const script of ['deploy-ftp-curl.sh', 'sync-ftp-from-remote.sh']) {
  test(`${script} sends no password to a server without encryption, and stops`, async (t) => {
    const server = await plainFtp(t);
    const result = await repo(t, REAL_CURL).run(`.github/scripts/${script}`, { FTP_SERVER: 'ftps://' + server.address });
    neverTold(server);
    assert.equal(server.told.filter(line => line === 'AUTH TLS').length, 1, 'one attempt, not one for each file');
    assert.notEqual(result.code, 0);
  });
}

for (const [certificate, name, trusted, login] of [
  ['a valid certificate', 'localhost', true, ['USER user', 'PASS test']],
  ['a certificate nobody vouches for', 'localhost', false, []],
  ['a certificate for another name', 'example.org', true, []],
]) {
  test(`the login goes only to a server with a valid certificate: ${certificate}`, async (t) => {
    for (const script of ['deploy-ftp-curl.sh', 'sync-ftp-from-remote.sh']) {
      const site = repo(t, REAL_CURL);
      const server = await tlsFtp(t, site.dir, name);
      site.file('.curlrc', 'insecure\n');   // a personal setting must not switch the check off
      await site.run(`.github/scripts/${script}`, { FTP_SERVER: 'ftps://' + server.address, CURL_HOME: site.dir, ...(trusted && { CURL_CA_BUNDLE: server.cert }) });
      assert.deepEqual(server.told.filter(line => /^(USER|PASS)\b/.test(line)).slice(0, 2), login, script);
    }
  });
}

test('the workflow keeps the password safe with the script of an older version too', async (t) => {
  const server = await plainFtp(t);
  const old = repo(t, REAL_CURL);
  old.file('.github/scripts/deploy-ftp-curl.sh', '#!/usr/bin/env bash\ncurl --silent --ftp-pasv -u "$FTP_USERNAME:$FTP_PASSWORD" "ftp://$FTP_SERVER/"\n');
  const step = workflow.split('- name: Deploy httpdocs to FTP')[1].split(/\n +run: *\|?/)[1];
  await old.run(step, { FTP_SERVER: server.address });
  neverTold(server);
});

test('a dry run logs in and compares, but uploads nothing', async (t) => {
  // Stands in for curl: hands out the list of an earlier deployment and notes every upload.
  const site = repo(t, 'while [[ $# -gt 1 ]]; do [[ $1 == -T ]] && file=$2; [[ $1 == -o ]] && list=$2; shift; done\n'
    + 'if [[ -n ${file:-} ]]; then echo "$1" >> uploads; else cp earlier "$list"; fi\n');
  const a = require('node:crypto').createHash('sha256').update('a\n').digest('hex');
  site.file('earlier', `${a} js/a.js\n`);
  const uploads = () => (fs.existsSync(path.join(site.dir, 'uploads')) ? fs.readFileSync(path.join(site.dir, 'uploads'), 'utf8').trim().split('\n') : []);
  const deploy = env => site.run('.github/scripts/deploy-ftp-curl.sh', { FTP_SERVER: 'example.org', ...env });

  const dry = await deploy({ DRY_RUN: 'true' });
  assert.deepEqual(uploads(), []);
  assert.equal(dry.code, 0, dry.text);
  assert.match(dry.text, /dry run.* 1\/2 /);
  assert.equal((await deploy({ DRY_RUN: 'false' })).code, 0);
  assert.deepEqual(uploads(), ['ftp://example.org/httpdocs/index.html', 'ftp://example.org/.opendisplay-deploy-manifest.txt']);
});

test('a dry run takes the script of its branch: the one of an older version would deploy', () => {
  // The expression of the workflow means the same in JavaScript.
  const ref = new Function('inputs', 'github', 'return ' + /ref: \$\{\{(.+)\}\}/.exec(workflow)[1]);
  const event = (inputs, tag = null) => ref(inputs, { ref: 'refs/heads/branch', event: { release: { tag_name: tag } } });
  assert.equal(event({ tag: '1.2.3', dry_run: true }), 'refs/heads/branch');
  assert.equal(event({ tag: '1.2.3', dry_run: false }), '1.2.3', 'deployed by hand');
  assert.equal(event({ tag: '', dry_run: false }), 'refs/heads/branch', 'deployed by hand');
  assert.equal(event({ tag: '1.2.3' }), '1.2.3', 'called for a new release');
  assert.equal(event({}, '1.2.3'), '1.2.3', 'a release published by hand');
});
