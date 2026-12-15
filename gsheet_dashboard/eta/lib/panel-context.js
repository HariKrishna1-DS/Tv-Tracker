// Presentation state only. Never persist consent, an approval token or a form
// submission here. A restored review always requires a new approval gesture.
export function panelContext(state, ui, build) {
  if (!state.previewId || !state.account || state.busy || !state.stats) return null;
  return {
    schema: 1, build, previewId: state.previewId, account: state.account,
    mode: state.mode, demo: !!state.demo, revision: state.revision,
    selected: [...ui.selected], filter: ui.filter, search: ui.search.slice(0, 500),
    view: ui.view, review: !!ui.review, batch: [...ui.batch]
  };
}

export function restorePanelContext(saved, state, readyIds, build) {
  if (!saved || saved.schema !== 1 || saved.build !== build || state.busy ||
      saved.previewId !== state.previewId || saved.account !== state.account ||
      saved.mode !== state.mode || saved.demo !== !!state.demo || saved.revision !== state.revision ||
      !Array.isArray(saved.selected) || !Array.isArray(saved.batch)) return null;
  const ready = new Set(readyIds);
  return {
    selected: [...new Set(saved.selected.filter(id => ready.has(id)))],
    filter: typeof saved.filter === 'string' ? saved.filter : 'actionable',
    search: typeof saved.search === 'string' ? saved.search.slice(0, 500) : '',
    view: ['work', 'coverage', 'history', 'settings', 'report'].includes(saved.view) ? saved.view : 'work',
    review: saved.review === true,
    batch: [...new Set(saved.batch.filter(id => ready.has(id)))]
  };
}
