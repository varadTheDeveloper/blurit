import test from 'node:test';
import assert from 'node:assert/strict';
import { publicKey, randomBytes } from './core.js';
import { hashes, problems, signRelease } from './release.js';

test('a release check notices every kind of change', () => {
  const secret = randomBytes(32);
  const key = publicKey(secret);
  const files = hashes();
  const page = { '/': 'a' };
  assert.ok(files['core.js'] && files['web/app.js'] && !files['RELEASE.json']);
  assert.ok(!Object.keys(files).some(f => f.startsWith('node_modules') || f.startsWith('data')));
  const release = signRelease(secret, '1.0.0', files, page);
  const check = (r = release, f = files, p = page, k = key) => problems(r, k, f, p).length;
  assert.equal(check(), 0);
  assert.equal(check(release, { ...files, 'core.js': 'x' }), 1);
  assert.equal(check(release, { ...files, 'evil.js': 'x' }), 1);
  const { 'core.js': _, ...missing } = files;
  assert.equal(check(release, missing), 1);
  assert.equal(check(release, files, { '/': 'b' }), 1);
  assert.equal(check({ ...release, version: '1.0.1' }), 1);
  assert.equal(check({ ...release, files: { ...files, 'core.js': 'x' } }), 1);
  assert.equal(check(release, files, page, publicKey(randomBytes(32))), 1);
});
