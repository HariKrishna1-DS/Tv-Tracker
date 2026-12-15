// Observe the order tab only. Transport activity is diagnostic, never proof
// of a saved ETA. Do not retain request bodies, headers, URLs or responses.
export function watchSave(page, orderURL) {
  if (!page?.on || !page.off) return null;
  const origin = new URL(orderURL).origin;
  const pending = new Set();
  let posts = 0, status = 0, failure = '', closed = false, retiring = false;
  function retireIfIdle() {
    if (!retiring || pending.size) return;
    stop();
    if (!closed) void page.close().catch(() => {});
  }
  function request(req) {
    if (req.method() !== 'POST' || req.frame() !== page.mainFrame() ||
        !['document', 'xhr', 'fetch'].includes(req.resourceType())) return;
    try { if (new URL(req.url()).origin !== origin) return; } catch { return; }
    posts++;
    pending.add(req);
  }
  function finish(req) {
    if (!pending.delete(req)) return;
    const code = req.response()?.status();
    if (code && status < 400) status = code;
    retireIfIdle();
  }
  function failed(req) {
    if (!pending.delete(req)) return;
    const reason = req.failure()?.errorText || '';
    failure = /^net::[A-Z0-9_]{1,60}$/.test(reason) ? reason : 'network failure';
    retireIfIdle();
  }
  function close() { closed = true; pending.clear(); stop(); }
  const events = { request, requestfinished: finish, requestfailed: failed, close };
  function stop() {
    for (const [event, listener] of Object.entries(events)) page.off(event, listener);
    pending.clear();
  }
  for (const [event, listener] of Object.entries(events)) page.on(event, listener);
  return {
    get observed() { return posts > 0; },
    get pending() { return pending.size > 0; },
    describe() {
      const result = [pending.size && 'response still pending', failure, status && 'HTTP ' + status, closed && 'tab closed'].filter(Boolean);
      return posts ? 'Order page POST observed' + (result.length ? ' (' + result.join(', ') + ')' : '') + '.' : 'No order page POST observed.';
    },
    retire() { retiring = true; retireIfIdle(); },
    stop
  };
}
