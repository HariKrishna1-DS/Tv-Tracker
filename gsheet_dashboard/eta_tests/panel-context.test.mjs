import { test } from 'node:test';
import assert from 'node:assert/strict';
import { panelContext, restorePanelContext } from '../eta/lib/panel-context.js';
const state = { previewId: 'preview', account: 'Tester', mode: 'sla', demo: false, revision: 10, stats: {}, busy: false };
const ui = { selected: new Set(['a']), filter: 'Proposed', search: 'Full Title', view: 'work', review: true, batch: ['a'] };
test('Sidebar restoration retains the exact selection and review without carrying approval', () => {
  const saved = panelContext(state, { ...ui, approved: true, approvalRequestId: 'never-store-this' }, 'test');
  const restored = restorePanelContext(saved, state, ['a', 'b'], 'test');
  assert.deepEqual(restored, { ...ui, selected: ['a'] });
  assert.equal('approved' in saved, false);
  assert.equal('approvalRequestId' in saved, false);
});
test('A deliberately empty selection stays empty on reopening', () => {
  const saved = panelContext(state, { ...ui, selected: new Set(), batch: [] }, 'test');
  assert.deepEqual(restorePanelContext(saved, state, ['a', 'b'], 'test').selected, []);
});
test('Stale, different-account, running, different-mode and upgraded review snapshots cannot reopen', () => {
  const saved = panelContext(state, ui, 'test');
  for (const patch of [{ previewId: 'another' }, { account: 'Other' }, { revision: 11 }, { busy: true }, { mode: 'ground' }, { demo: true }])
    assert.equal(restorePanelContext(saved, { ...state, ...patch }, ['a'], 'test'), null);
  assert.equal(restorePanelContext(saved, state, ['a'], 'new-build'), null);
});
test('Ineligible or unknown product IDs cannot be restored into an approval selection', () => {
  const saved = panelContext(state, { ...ui, selected: new Set(['a', 'b', 'unknown']), batch: ['a', 'b'] }, 'test');
  assert.deepEqual(restorePanelContext(saved, state, ['a'], 'test').selected, ['a']);
  assert.deepEqual(restorePanelContext(saved, state, ['a'], 'test').batch, ['a']);
  assert.equal(panelContext({ ...state, busy: true }, ui, 'test'), null);
});
