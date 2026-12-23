// Browser key store: candidates vs confirmed, staging with read-back, pins, the 2.x store import.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const KS = require('../httpdocs/js/od-keystore.js');

const A = '00112233445566778899aabbccddeeff', B = 'ffeeddccbbaa99887766554433221100', C = '0f'.repeat(16), D = 'a0'.repeat(16);
const mk = (o = {}) => new KS.KeyStore(Object.assign({ storage: KS.memoryStorage(), now: () => 1 }, o));

test('candidates never replace a confirmed key; promote retains unrelated candidates', () => {
  const s = mk();
  assert.equal(s.addCandidate('OD1', 'nonsense'), false);
  assert.equal(s.addCandidate('OD1', A.toUpperCase().replace(/(..)/g, '$1:').slice(0, -1)), true);
  s.addCandidate('OD1', B); s.addCandidate('OD1', A);
  assert.deepEqual(s.keysToTry('OD1'), [A, B]);
  s.promote('OD1', B, { uid: '0102030405060708' });
  const r = s.get('OD1');
  assert.equal(r.confirmed, B); assert.deepEqual(r.candidates.map(c => c.key), [A]); assert.equal(r.sec2, true); assert.equal(r.uid, '0102030405060708');
  s.addCandidate('OD1', C); s.addCandidate('OD1', D); s.addCandidate('OD1', A);
  assert.deepEqual(s.keysToTry('OD1'), [B, A, D, C], 'confirmed first, retaining every candidate');
});

test('stage() writes, reads back and puts the pending key first; refuses when storage fails', () => {
  const s = mk();
  s.promote('OD1', A);
  s.stage('OD1', B, 'rotate');
  assert.deepEqual(s.keysToTry('OD1'), [A, B]);
  assert.equal(s.get('OD1').candidates[0].source, 'pending-rotate');
  const bad = mk({ storage: { getItem: () => null, setItem: () => { throw new Error('quota'); }, removeItem: () => {} } });
  assert.equal(bad.durable(), false);
  assert.throws(() => bad.stage('OD1', A, 'claim'), e => e instanceof KS.Sec2StorageError && e.textKey === 'storage_not_durable');
  const lying = KS.memoryStorage();
  const orig = lying.getItem;
  lying.getItem = k => (k === KS.STORE_KEY ? null : orig(k));
  assert.throws(() => mk({ storage: lying }).stage('OD1', A, 'claim'), KS.Sec2StorageError);
  assert.equal(mk({ storage: null }).durable(), typeof localStorage !== 'undefined');
});

test('persisted() reports the browser answer and never throws', async () => {
  assert.equal(await mk({ persisted: async () => true }).persisted(), true);
  assert.equal(await mk({ persisted: async () => { throw new Error('x'); } }).persisted(), false);
  assert.equal(await mk().persisted(), false);
});

test('forget keeps the SEC2 pin unless asked; pins, displaySeen and the rotation opt-out persist', () => {
  const storage = KS.memoryStorage();
  const s = mk({ storage });
  s.promote('OD1', A); s.setDisplaySeen('OD1'); s.setNoRotate('OD1', true);
  const t = mk({ storage });
  assert.equal(t.isPinned('OD1'), true); assert.equal(t.displaySeen('OD1'), true); assert.equal(t.noRotate('OD1'), true);
  t.forget('OD1');
  assert.equal(t.hasAnyKey('OD1'), false); assert.equal(t.isPinned('OD1'), true);
  t.forget('OD1', { unpin: true });
  assert.equal(t.get('OD1'), null);
});

test('the 2.x key store is imported as a candidate and left untouched', () => {
  const storage = KS.memoryStorage();
  storage.setItem(KS.V1_STORE_KEY, JSON.stringify({ OD1: A.toUpperCase(), OD2: 'bad' }));
  const s = mk({ storage });
  assert.equal(s.importV1('OD1'), true);
  assert.equal(s.importV1('OD2'), false);
  assert.equal(s.get('OD1').candidates[0].source, 'v1-store');
  assert.equal(JSON.parse(storage.getItem(KS.V1_STORE_KEY)).OD1, A.toUpperCase());
});

test('a damaged store reads as empty; export text names the device and its keys', () => {
  const storage = KS.memoryStorage();
  storage.setItem(KS.STORE_KEY, '{not json');
  const s = mk({ storage });
  assert.deepEqual(s.names(), []);
  assert.throws(() => s.promote('OD1', A), e => e instanceof KS.Sec2StorageError, 'M1: not overwritten');
  assert.equal(s.quarantine(), '{not json', 'explicit recovery returns the old text');
  assert.ok([...storage._map.keys()].some(k => k.startsWith(KS.STORE_KEY + '.unreadable.')), 'and keeps a copy');
  assert.equal(s.quarantine(), null);
  s.promote('OD1', A);
  assert.match(s.exportText('OD1'), new RegExp('Device: OD1[\\s\\S]*Key: ' + A));
  assert.equal(s.exportText('nope'), null);
});

test('keyFromText finds the key in what people paste, keyProblem says what is wrong with the rest', () => {
  const s = mk();
  s.promote('OD1', A, { uid: '0102030405060708' }); s.addCandidate('OD1', B);
  const backup = s.exportText('OD1');
  const inFours = key => key.replace(/(.{4})/g, '$1 ');
  for (const text of [A, ' ' + A.toUpperCase() + ' ', A.replace(/(..)/g, '$1:'), A.replace(/(.{8})/g, '$1-'), '0x' + A, '"' + A + '"', 'Key: ' + A, 'key:' + A, 'Key: ' + inFours(A),
    backup, backup.replace(/\n/g, ' '), 'Key: ' + A + '\nPossible key: ' + B,
    'Key: ' + inFours(A) + '\nPossible key: ' + B, 'Key: ' + inFours(A) + '\nPossible key: ' + inFours(B), 'https://opendisplay.org/firmware/toolbox/?device=OD1&key=' + A + '&x=1']) {
    assert.equal(KS.keyFromText(text), A, text);
    assert.equal(KS.keyProblem(text), '', text);
  }
  const rule = 'A key has 32 characters (0-9, a-f).';
  for (const [text, problem] of [['', rule], ['  ', rule], [null, rule], [A.slice(1), rule + ' This one has 31.'], [A + '0', rule + ' This one has 33.'],
    ['Key: ' + A.slice(1), rule + ' This one has 31.'], ['0x' + A.slice(1), rule + ' This one has 31.'], [A.replace('0', 'O'), rule + ' “O” is not one of them.'], ['OD111111', rule + ' “O” is not one of them.']]) {
    assert.equal(KS.keyFromText(text), null, text);
    assert.equal(KS.keyProblem(text), problem, text);
  }
});

test('H1: a typed key is tried even when three older candidates exist', () => {
  const s = new KS.KeyStore({ storage: KS.memoryStorage() });
  const n = 'OD1A2B3C';
  s.addCandidate(n, '11'.repeat(16), 'v1-store');
  s.addCandidate(n, '22'.repeat(16), 'user');
  s.addCandidate(n, '33'.repeat(16), 'user');
  s.addCandidate(n, '44'.repeat(16), 'user');          // the right key, typed last
  assert.equal(s.keysToTry(n)[0], '44'.repeat(16));
  // Re-adding the 2.x store key on the next connect must not push the typed key out.
  s.addCandidate(n, '11'.repeat(16), 'v1-store');
  assert.equal(s.keysToTry(n)[0], '44'.repeat(16));
  // Typing an older candidate again moves it to the front.
  s.addCandidate(n, '22'.repeat(16), 'user');
  assert.deepEqual(s.keysToTry(n).slice(0, 2), ['22'.repeat(16), '44'.repeat(16)]);
  // The confirmed key stays first.
  s.promote(n, '44'.repeat(16));
  s.addCandidate(n, '55'.repeat(16), 'link');
  assert.deepEqual(s.keysToTry(n).slice(0, 2), ['44'.repeat(16), '55'.repeat(16)]);
});

test('M1: a damaged or newer-format store is never overwritten', () => {
  for (const raw of ['{bad json', JSON.stringify({ format: 2, devices: { OD9: { confirmed: 'aa'.repeat(16) } } })]) {
    const st = KS.memoryStorage();
    st.setItem(KS.STORE_KEY, raw);
    const s = new KS.KeyStore({ storage: st });
    assert.equal(s.unreadable(), true);
    assert.deepEqual(s.keysToTry('OD1A2B3C'), [], 'reads see it as empty');
    assert.throws(() => s.addCandidate('OD1A2B3C', '11'.repeat(16)), e => e instanceof KS.Sec2StorageError);
    assert.throws(() => s.pin('OD1A2B3C'), e => e instanceof KS.Sec2StorageError);
    assert.throws(() => s.stage('OD1A2B3C', '11'.repeat(16), 'claim'), e => e instanceof KS.Sec2StorageError, 'no claim without a place for the key');
    assert.throws(() => s.forget('OD9'), e => e instanceof KS.Sec2StorageError);
    assert.equal(st.getItem(KS.STORE_KEY), raw, 'left exactly as it was');
  }
  const fresh = new KS.KeyStore({ storage: KS.memoryStorage() });
  assert.equal(fresh.unreadable(), false);
  assert.equal(fresh.addCandidate('OD1', '11'.repeat(16)), true, 'an empty store is still writable');
});

test('unpin: only on request; keeps the keys; a later SEC2 session pins again', () => {
  const t = new KS.KeyStore({ storage: KS.memoryStorage() });
  assert.equal(t.unpin('OD1'), false, 'nothing to release');
  t.addCandidate('OD1', '42'.repeat(16)); t.pin('OD1', '0102030405060708');
  t.unpin('OD1');
  assert.equal(t.isPinned('OD1'), false);
  assert.equal(t.hasAnyKey('OD1'), true);
  t.pin('OD1');
  assert.equal(t.isPinned('OD1'), true);
});
