import assert from 'node:assert/strict';
import test from 'node:test';
import { flaggedText, statusText, typed } from './say.js';

const key = 'k'.repeat(43);
const now = Date.parse('2026-12-20T13:00:00Z');

test('the shown command works as typed and leaves the user name out', { skip: process.platform === 'win32' }, () => {
  assert.equal(typed({ env: { BLURIT_DIR: '/home/ann/.blurit-node' }, platform: 'linux', home: '/home/ann' }), '~/.blurit-node/blurit');
  assert.equal(typed({ env: {}, platform: 'linux' }), 'node blurit.js');
});

test('the shown Windows command works as typed and leaves the user name out', { skip: process.platform !== 'win32' }, () => {
  const LOCALAPPDATA = 'C:\\Users\\ann\\AppData\\Local';
  // blurit.cmd hands over its folder with a dot at the end.
  assert.equal(typed({ env: { LOCALAPPDATA, BLURIT_DIR: LOCALAPPDATA + '\\BluritNode\\.' } }), '& "$env:LOCALAPPDATA\\BluritNode\\blurit.cmd"');
  assert.equal(typed({ env: { LOCALAPPDATA, BLURIT_DIR: 'D:\\Other' } }), '& "D:\\Other\\blurit.cmd"');
});

test('reported posts come with the whole command that hides them', () => {
  assert.match(flaggedText([], 'blurit', now), /^No reported posts/);
  const text = flaggedText([{ key, at: '2026-12-20T12:20:00.000Z', text: 'bad\u001b[2J\nwords' }], 'blurit', now);
  assert.match(text, /^1 reported post on this node:/);
  assert.ok(text.includes(`\n  blurit hide ${key}`));
  assert.ok(text.includes('about 40 minutes ago'));
  assert.ok(!text.includes('\u001b'), 'a post cannot control the terminal');
  assert.match(flaggedText([{ key, at: '2026-12-20T11:50:00.000Z', text: 'a' }, { key, at: '2026-12-20T12:50:00.000Z', text: 'b' }], 'blurit', now),
    /^2 reported posts[^]*about 1 hour ago[^]*a short time ago/);
});

test('the status is readable', () => {
  assert.equal(statusText({ posts: 12, nodes: 4 }), 'Your node is running.\nPosts on the board: 12\nOther nodes found:  4');
  assert.match(statusText({ posts: 0, nodes: 0 }), /few minutes/);
});
