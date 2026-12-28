import test from 'node:test';
import assert from 'node:assert/strict';
import { scenarios } from '../checks/presets.mjs';
import { isDeniedStop } from '../checks/session.mjs';

function permission(change = {}) {
  return scenarios({ suite: 'smoke', with: 'permission',
    profile: { apiVersion: 1, cases: { permission: change } } }).at(-1);
}

test('only a single rejected approval followed by a native stop satisfies the permission check', () => {
  const item = permission({ prompt: 'Request one safe approval.' });
  const signal = new AbortController().signal;
  const stop = { code: 'ABORTED' };
  assert.equal(item.expect, 'denied');
  assert.equal(isDeniedStop(item, 1, true, signal, stop), true);
  for (const count of [0, 2]) assert.equal(isDeniedStop(item, count, true, signal, stop), false);
  assert.equal(isDeniedStop(item, 1, false, signal, stop), false);
  assert.equal(isDeniedStop(item, 1, true, AbortSignal.abort(), stop), false);
  for (const code of ['TIMEOUT', 'CARD', 'EOF', 'UNEXPECTED_QUESTION', undefined]) {
    assert.equal(isDeniedStop(item, 1, true, signal, { code }), false);
  }
  assert.equal(isDeniedStop({ ...item, id: 'cancel' }, 1, true, signal, stop), false);
});

test('an explicit expected response still requires text after approval rejection', () => {
  const signal = new AbortController().signal;
  for (const expect of ['denied', 'refused']) {
    const item = permission({ expect });
    assert.equal(item.expect, expect);
    assert.equal(isDeniedStop(item, 1, true, signal, { code: 'ABORTED' }), false);
  }
});
