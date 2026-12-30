// Reads are isolated; prepare/submit run in MAIN to use the visible Telerik
// picker's public client API. Both paths verify the allowed origin and account.
// All writes use the visible Add Reminder form; no private endpoints are used.
export async function pageCommand(command, arg = {}, serializeErrors = false) {
  // Hidden tabs can throttle chained page timers to once a minute. The worker
  // also wakes these readiness checks; timers are only a fallback. A hard lease
  // prevents a delayed injection/wait from touching the form after timeout.
  const lease = arg.transport;
  const channel = lease && /^pace-wake-[0-9a-f-]{36}$/.test(lease.channel) ? lease.channel : null;
  let wake, stage = 'Reading the page';
  const onWake = event => { if (event.detail && typeof event.detail === 'object') event.detail.stage = stage; wake?.(); };
  if (channel) document.addEventListener(channel, onWake);
  const execute = async () => {
  let submitAttempted = false;
  try {
  const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])])) : value;
  const same = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
  const $ = s => document.querySelector(s), all = (s, root = document) => [...root.querySelectorAll(s)];
  const text = el => (el?.innerText || '').replace(/\s+/g, ' ').trim();
  const visible = el => !!el && !!el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
  const must = (ok, message) => { if (!ok) throw new Error(message); };
  const checkLease = () => {
    if (lease && !(channel && Number.isFinite(lease.expiresAt) && Date.now() < lease.expiresAt)) throw Object.assign(new Error('This page command expired. Its delayed attempt was stopped before any further form action.'), { code: 'PACE_COMMAND_EXPIRED' });
  };
  checkLease();
  const wait = async (fn, message, timeout = 25000) => {
    stage = message;
    const until = Date.now() + timeout;
    do {
      checkLease(); const value = fn(); if (value) return value;
      await new Promise(resolve => {
        let timer;
        const done = () => { clearTimeout(timer); if (wake === done) wake = null; resolve(); };
        wake = done; timer = setTimeout(done, 125);
      });
    } while (Date.now() < until);
    checkLease(); throw new Error(message);
  };
  const one = (nodes, message) => { must(nodes.length === 1, message); return nodes[0]; };
  const C = '#ctl00_ContentPlaceHolder1_', queue = C + 'rdgTaskSummary_ctl00', products = C + 'grdWorkflowInstances_ctl00';
  const panel = C + 'ucReminders_pnlReminder', popup = C + 'ucReminders_PopupAddEditReminder';
  const description = C + 'ucReminders_txtDescription', notesTable = C + 'OrderCommentControl1_dgComments';
  const readAccount = () => {
    must(location.origin === 'https://tv.datatracetitle.com', 'Finish signing in to TitleVision first.');
    const m = document.body.innerText.match(/You are currently logged in as\s+([^\r\n]+?)\.(?:\s|$)/);
    must(m, 'The signed-in TitleVision account could not be verified. Finish signing in, then preview again.');
    const account = m[1].replace(/\s+/g, ' ').trim();
    must(!arg.account || account === arg.account, 'The signed-in account changed. Preview again.');
    return account;
  };
  if (command === 'clarification') {
    await wait(() => document.body && $(products), 'The order overview did not load. Try the clarification check again.');
  }
  const account = readAccount();
  if (command === 'account') return { account };
  if (command === 'discover') {
    const links = all('a[href]').filter(a => /^All\s+Active\s*(?:&|and|\/)\s*Available(?:\s+Tasks)?\s*\*?$/i.test(text(a)));
    return { url: one(links, "Show the navigation link 'All Active & Available' in TitleVision, then preview again.").href };
  }
  const etaComment = cell => {
    // A visually empty label can contain NBSP or zero-width layout characters.
    // Do not strip them from real multilingual comments or treat literal notes
    // such as "N/A" as blank.
    const commentText = value => {
      const normalized = String(value || '').replace(/\s+/g, ' ').trim();
      return normalized.replace(/[\u200b-\u200d\u2060\ufeff]/gu, '').trim() ? normalized : '';
    };
    const shown = commentText(text(cell)), labels = all('[id$="_lblEtaComments"]', cell);
    if (!labels.length) return shown;
    const label = one(labels, 'The ETA Comments label is ambiguous. Refresh the queue.');
    const expanded = ['title', 'aria-label'].map(name => commentText(label.getAttribute(name))).filter(Boolean);
    if (!expanded.length) return shown;
    must(new Set(expanded).size === 1, 'The ETA Comments tooltip and accessible label disagree. Refresh the queue.');
    const full = expanded[0], abbreviated = shown.match(/^(.*?)(?:\.{2,3}|…)$/u), prefix = abbreviated?.[1].trim();
    must(full === shown || prefix && prefix.length >= 24 && full.startsWith(prefix) && full.length > prefix.length,
      'The ETA Comments tooltip disagrees with the visible comment. Refresh the queue.');
    return full;
  };
  // TitleVision can return the signed-in queue shell with an Order Task Alert
  // instead of results. An old grid under that alert is not fresh evidence.
  const checkQueueAlert = () => {
    if (!visible($('#btnPopCancelOk'))) return;
    const body = text(document.body);
    if (!/Order Task Alert/i.test(body)) return;
    if (/Order Task Alert\s*An unspecified error occurred\.?/i.test(body)) {
      throw Object.assign(new Error('TitleVision returned an Order Task Alert while loading the task queue. Refresh the preview when the queue is available.'), { code: 'TV_QUEUE_ALERT' });
    }
    throw new Error('TitleVision blocked the task queue with an Order Task Alert. Check the queue before continuing.');
  };
  // Clarification checks can encounter a different Telerik grid ID. Match the
  // visible task table by its identity columns inside the authenticated panel.
  const taskColumns = ['Order Number','Product','Arrival Time','Task Status'];
  const taskHeader = table => [...table.rows].find(row => {
    const names = [...row.cells].map(cell => text(cell).replace(/\*$/, '').trim());
    return taskColumns.every(name => names.includes(name));
  });
  const taskGrid = () => {
    const standard = $(queue);
    if (!arg.clarification) return standard;
    const panel = $(C + 'pnlResults');
    const tables = panel ? all('table', panel) : [];
    if (panel?.tagName === 'TABLE') tables.push(panel);
    if (standard && !tables.includes(standard)) tables.push(standard);
    const matches = tables.filter(table => visible(table) && taskHeader(table));
    must(matches.length <= 1, 'More than one task grid is visible. Check the TitleVision queue.');
    return matches[0];
  };
  const taskCount = () => text($(C + 'lblTaskRecordCount')).match(/([\d,]+)\s+Record/i) ||
    (arg.clarification && text($(C + 'pnlResults')).match(/([\d,]+)\s+items?\s+in\s+[\d,]+\s+pages?/i));
  const queueData = () => {
    checkQueueAlert();
    const table = taskGrid(); must(visible(table), 'The task queue is not visible.');
    const headers = arg.clarification ? [...taskHeader(table).cells].map(text) : all('thead th', table).map(text);
    const slaIndex = headers.findIndex(h => h.replace(/\*/g, '').trim() === 'SLA Expiration');
    const etaIndex = headers.findIndex(h => h.replace(/\*/g, '').trim() === 'ETA');
    const commentIndex = headers.findIndex(h => h.replace(/\*/g, '').trim() === 'ETA Comments');
    const link = arg.clarification ? 'a[title="Order Overview"],a[href*="OrderOverview.aspx?" i]' : 'a[title="Order Overview"]';
    const rows = (arg.clarification ? [...table.rows] : all('tr', table)).filter(r => r.querySelector(link)).map(r => {
      const cells = [...r.children].filter(e => e.tagName === 'TD');
      const isRed = cell => !!cell && [cell, ...all('*', cell)].some(e => {
        if (!text(e) || !visible(e)) return false;
        const rgb = getComputedStyle(e).color.match(/[\d.]+/g)?.map(Number);
        return rgb && rgb[0] >= 128 && rgb[0] > rgb[1] * 1.5 && rgb[0] > rgb[2] * 1.5;
      });
      const readCell = (cell, index) => {
        if (!arg.clarification) return index === commentIndex ? etaComment(cell) : text(cell);
        const shown = text(cell);
        if (!/(?:\.{2,}|…)$/.test(shown)) return shown;
        const prefix = shown.replace(/(?:\.{2,}|…)$/, '').trim().toLowerCase();
        for (const node of [cell, ...all('[title],[data-original-title],[aria-label]', cell)]) {
          for (const key of ['title', 'data-original-title', 'aria-label']) {
            const full = node.getAttribute(key)?.trim();
            if (prefix && full?.toLowerCase().startsWith(prefix) && full.length > shown.length) return full;
          }
        }
        return shown;
      };
      return { cells: cells.map(readCell), href: r.querySelector(link).getAttribute('href'), sla_red: isRed(cells[slaIndex]), eta_red: isRed(cells[etaIndex]) };
    });
    const count = taskCount();
    must(count, 'The total task count could not be read.');
    const root = table.closest('.RadGrid') || table.parentElement;
    const pageNumbers = all('.rgCurrentPage, [aria-current="page"]', root).filter(visible).map(text).filter(t => /^\d+$/.test(t)).map(Number);
    must(new Set(pageNumbers).size <= 1, 'The queue page indicators disagree. Refresh the queue.');
    return { account: readAccount(), headers, rows, total: Number(count[1].replaceAll(',', '')), page_number: pageNumbers[0] || null };
  };
  const pageIdentity = data => {
    const indexes = ['Order Number', 'Product', 'Arrival Time'].map(name => data.headers.findIndex(h => h.replace(/\*/g, '').trim() === name));
    must(indexes.every(i => i >= 0), 'The queue identity columns changed. Refresh the queue.');
    return JSON.stringify(data.rows.map(row => [row.href, ...indexes.map(i => row.cells[i])]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
  };
  if (command === 'queue') {
    await wait(() => {
      checkQueueAlert();
      if (!arg.clarification) return visible($(queue));
      const count = taskCount();
      return count && (taskGrid() || (Number(count[1]) === 0 && visible($(C + 'pnlResults')) &&
        /no (?:records?|results?|tasks?|items?) (?:found|available|to display)/i.test(text($(C + 'pnlResults')))));
    }, 'The task queue did not load. Check the queue in TitleVision and refresh the preview.', arg.clarification ? 35000 : 25000);
    if (arg.clarification && !taskGrid()) return {account, headers:taskColumns,rows:[],total:0};
    return queueData();
  }
  if (command === 'next' || command === 'first') {
    const before = queueData(), previous = pageIdentity(before), name = command === 'next' ? /^Next Page$/i : /^First Page$/i;
    const table = taskGrid(), root = table.closest('.RadGrid') || table.parentElement;
    const navigation = all('a,button,input', root).filter(e => visible(e) && name.test(e.getAttribute('aria-label') || e.title || e.value || text(e)) && !e.disabled && e.getAttribute('aria-disabled') !== 'true');
    // Telerik may repeat its pager above and below the grid. Both navigate the
    // same queue; use the first enabled matching control inside this grid.
    must(navigation.length, 'Not all tasks are visible. Choose Show all rows in TitleVision, then preview again.');
    navigation[0].click();
    return await wait(() => {
      checkQueueAlert();
      if (!visible(taskGrid())) return false;
      const current = queueData();
      if (pageIdentity(current) === previous) return false;
      if (before.page_number && current.page_number) {
        const expected = command === 'first' ? 1 : before.page_number + 1;
        if (current.page_number !== expected) return false;
      }
      return current;
    }, 'Queue pagination did not advance to a different set of orders.');
  }
  const identity = () => {
    const header = $(C + 'OrderWorkflowDetails1_pnlOrderDetailsHeader') || $('#Table2');
    const escaped = String(arg.order?.number || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    must(escaped && header && new RegExp('(^|[^\\w-])' + escaped + '(?![\\w-])').test(text(header)), 'The order header does not match the selected order.');
    const expected = new URL(arg.order.url);
    must(location.pathname.toLowerCase() === '/orderoverview.aspx' && new URL(location.href).searchParams.get('PublicOrderId') === expected.searchParams.get('PublicOrderId'), 'The order page changed.');
  };
  const readProducts = () => {
    const table = $(products); must(table, 'The product table is unavailable.');
    const headers = all('thead th', table).map(text);
    const expected = { 2: 'Product', 3: 'External Product Number', 7: 'Arrival Time', 9: 'Completed Time', 10: 'Delivery Time', 11: 'Cancelled Time', 13: 'SLA/NB' };
    must(Object.entries(expected).every(([i, v]) => headers[i] === v), 'The product table columns changed. Review this order.');
    const records = all('tr', table).filter(r => /^ctl00_ContentPlaceHolder1_grdWorkflowInstances_ctl00__\d+$/.test(r.id)).map(r => {
      const c = [...r.children].filter(e => e.tagName === 'TD').map(text), alarm = r.querySelector('[title="Add Reminder"]');
      must(c.length === 20, 'The product row layout changed.');
      const next = r.nextElementSibling;
      const reviewPending = next && !/^ctl00_ContentPlaceHolder1_grdWorkflowInstances_ctl00__\d+$/.test(next.id || '') &&
        all('[id$="_grdTasks_ctl00"] tr', next).some(task => /^ETAReview\s*\((?:Available\b|In Progress\b|Suspended\b)/i.test(text(task)));
      const tasks = [];
      if (command === 'clarification' && next && !/^ctl00_ContentPlaceHolder1_grdWorkflowInstances_ctl00__\d+$/.test(next.id || '')) {
        for (const grid of all('[id$="_grdTasks_ctl00"]', next)) {
          const cols = [...(grid.tHead?.rows[0]?.cells || [])].map(text);
          const start = cols.indexOf('Arrival Time'), end = cols.indexOf('Completed Time');
          if (start < 0 || end < 0) continue;
          for (const body of grid.tBodies) for (const task of body.rows) {
            if (task.cells.length !== cols.length || !text(task.cells[start])) continue;
            tasks.push({arrival:text(task.cells[start]), completed:text(task.cells[end])});
          }
        }
      }
      const workflowNumber = command === 'clarification' && r.querySelector('[id$="_hdnWFId" i]')?.value;
      return { ...(/^\d+$/.test(workflowNumber) ? {wfid:workflowNumber} : {}), product: c[2], external_id: c[3], arrival: c[7], sla: c[13], alarm_id: alarm?.id || '', completed: c[9], delivered: c[10], cancelled: c[11], suspended: c[12], alarm_action: alarm?.getAttribute('onclick') || '', public_id: r.querySelector('[id$="_hdnPublicWorkflowInstanceId"]')?.value || '', ...(tasks.length ? {tasks} : {}), ...(reviewPending ? { eta_review_pending: true } : {}) };
    });
    must(records.length, 'No product rows could be read.'); return records;
  };
  const readReminders = () => {
    const root = $(panel); must(root, 'The reminder list is unavailable.');
    const rawDescription = cell => {
      const read = node => {
        if (node.nodeType === 3) return node.nodeValue || '';
        if (node.nodeType !== 1) return '';
        if (node.tagName === 'BR') return '\n';
        // Inline text and explicit line breaks expose wording. Controls,
        // hidden text or layout blocks cannot prove verbatim saved content.
        if (node !== cell && (!['SPAN', 'B', 'STRONG', 'I', 'EM', 'U', 'FONT'].includes(node.tagName) || !visible(node))) return null;
        let value = '';
        for (const child of node.childNodes) { const part = read(child); if (part === null) return null; value += part; }
        return value;
      };
      // ASP.NET renders the saved value in this specific label, with newline
      // indentation around it in the TD. Those template text nodes are not
      // part of the comment. Do not trim/collapse the label's actual content:
      // manual/Excel spaces and line breaks still require exact verification.
      const labels = [...cell.querySelectorAll?.('[id$="_lblDescription"]') || []];
      if (labels.length) {
        const label = labels[0];
        if (labels.length !== 1 || label.parentNode !== cell || label.tagName !== 'SPAN' || !visible(label)) return null;
        if ([...cell.childNodes].some(node => node !== label && node.nodeType !== 8 &&
          !(node.nodeType === 3 && /^[\t\r\n ]*$/.test(node.nodeValue || '')))) return null;
        return read(label);
      }
      return read(cell);
    };
    const rows = all('[id$="_gvReminders"] tr', root).filter(r => !r.closest('[id$="PopupAddEditReminder"]') && ![...r.children].some(c => c.querySelector('table'))).map(r => {
      const cells = [...r.children].filter(e => e.tagName === 'TD'), c = cells.map(text);
      if (c.length <= 1 && !/^\(ETA\)/.test(c[0] || '')) return null;
      must(c.length >= 8 && c[3] && c[5], 'An existing reminder cannot be read safely. Review its description and related product in TitleVision.');
      must(c[0], 'An existing reminder has a blank Due Date. Review that reminder in TitleVision; no date will be guessed.');
      must(/^\d{1,2}\/\d{1,2}\/\d{4} \d{1,2}:\d{2}(?::\d{2})? [AP]M$/i.test(c[0]), 'An existing reminder has an unreadable Due Date. Review that reminder in TitleVision; no date will be guessed.');
      const edits = all('a,button,input', r).filter(e => (text(e) || e.value || '').trim() === 'Edit');
      const actions = all('a,button,input', r).map(e => (text(e) || e.value || '').trim());
      const awaitingReview = actions.includes('Accept') && actions.includes('Deny');
      return { due: c[0], description: c[3], description_raw: rawDescription(cells[3]), related: c[5], edit_id: edits.length === 1 ? edits[0].id : '', edit_href: edits.length === 1 ? edits[0].getAttribute('href') || '' : '', ...(awaitingReview ? { approval_state: 'pending' } : {}) };
    }).filter(Boolean);
    must(rows.length || text(root).includes('You have no reminders set.'), 'The existing reminder list is unreadable.');
    return rows;
  };
  let firstComment = null;
  const readNotes = () => {
    const table = $(notesTable), product = $(C + 'OrderCommentControl1_ProductsDdl');
    must(table && product && /^(?:all|<all>)$/i.test(product.selectedOptions[0]?.textContent.trim()), 'Show ALL product comments before previewing.');
    const headers = [...(table.rows[0]?.cells || [])].map(text);
    must(headers.length === 4 && headers[0].startsWith('Flag') && headers[1].startsWith('TimeStamp') && headers[2].startsWith('User'), 'The order Comments columns changed.');
    must(all('select', table).every(s => /^(?:all|<all>)$/i.test(s.selectedOptions[0]?.textContent.trim())), 'Show all timestamps, users and flags in Comments.');
    return [...table.rows].slice(1).map((r,index) => {
      const c = [...r.cells].map(text); must(c.length === 4 && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(c[1]), 'Comments are paginated or have unreadable timestamps. Show all comments.');
      const d = new Date(c[1].replace(' ', 'T') + (c[1].length === 16 ? ':00Z' : 'Z')); must(!isNaN(d) && d.toISOString().slice(0, c[1].length).replace('T', ' ') === c[1], 'A comment timestamp is invalid.');
      if (command === 'clarification' && index === 0) firstComment = {timestamp:c[1],user:c[2],text:c[3]};
      return { timestamp: c[1], text: c[3], ...(command === 'clarification' ? {user:c[2], position:index} : {}) };
    }).filter(n => n.text);
  };
  await wait(() => $(products), 'The order overview did not load.'); identity();
  if (command === 'clarification') {
    const workflows = readProducts();
    try { return { workflows, notes: readNotes(), firstComment }; }
    catch (error) { return { workflows, notes: [], firstComment, notes_issue: error.message }; }
  }
  if (command === 'inspect') {
    const snapshot = { workflows: readProducts(), reminders: readReminders(), notes: [], notes_issue: '' };
    // One order snapshot can be reused for blank and overdue sibling products.
    // Read evidence even when the first queue row has an empty ETA comment.
    try { snapshot.notes = readNotes(); } catch (e) { snapshot.notes_issue = e.message; }
    return snapshot;
  }
  if (command === 'reminders') return readReminders();
  if (command === 'save-state') return { reminders: readReminders(), workflows: readProducts(), validation: all('[role="alert"], .validation-summary-errors, .field-validation-error, span[id*="Validator"]')
    .filter(visible).map(text).filter(Boolean).join(' ').slice(0, 1000) };
  const buttons = (pattern, root) => all('button,input[type="submit"],input[type="button"],a[role="button"]', root).filter(e => visible(e) && pattern.test(e.value || text(e)) && !e.disabled);
  if (command === 'cancel') {
    const p = $(popup); checkLease();
    if (visible(p)) one(buttons(/^Cancel$/i, p), 'Cancel is unavailable. Close the reminder form manually.').click();
    await wait(() => !visible($(popup)), 'The reminder form did not close. No preparation will be retried.', 5000);
    return true;
  }
  const plan = arg.plan;
  must(plan && plan.account === account, 'No approved plan for this account.');
  // Independent guard in the serialized MAIN-world command: stale worker plans
  // and direct command calls cannot bypass the temporary product boundary.
  const pausedProduct = value => {
    const label = String(value ?? '').replace(/\s+/g, ' ').trim(), name = label.toLowerCase().replace(/[^a-z0-9]/g, '');
    return name === 'clientreview' || /(?:\.{2,}|…)$/u.test(label) && name.length >= 9 && 'clientreview'.startsWith(name);
  };
  must(![arg.order?.product, plan.order?.product, plan.workflow?.product, plan.notice_workflow?.product].some(pausedProduct), 'ClientReview ETA updates are temporarily paused. Nothing was submitted.');
  const checkLiveProductPolicy = workflows => must(!workflows.some(w => pausedProduct(w.product) && [plan.workflow, plan.notice_workflow].some(p => p && (w.external_id === p.external_id && w.arrival === p.arrival || w.alarm_id && w.alarm_id === p.alarm_id))), 'ClientReview ETA updates are temporarily paused. Nothing was submitted.');
  must(Number.isFinite(plan.target), 'The approved ETA is invalid.');
  const targetParts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(plan.target).map(part => [part.type, part.value]));
  const targetHour = Number(targetParts.hour), targetMinute = Number(targetParts.minute);
  const targetDate = `${targetParts.month}/${targetParts.day}/${targetParts.year}`;
  const targetTime = plan.eta_input?.label;
  must(plan.eta_input?.target === plan.target && plan.eta_input?.hour === targetHour && plan.eta_input?.minute === targetMinute && plan.eta_input?.displayDate === plan.date, 'The selected ETA did not reach the form intact. Refresh Pace.');
  must(plan.date === targetDate && Number(targetParts.second) === 0, 'The approved ETA date/time is inconsistent.');
  if (plan.eta_submission) {
    const s = plan.eta_submission;
    must(s.version === 1 && s.zone === 'America/New_York' && s.target === plan.target && s.utc === new Date(plan.target).toISOString() &&
      s.date === `${targetParts.year}-${targetParts.month}-${targetParts.day}` && s.time === `${targetParts.hour}:${targetParts.minute}` &&
      s.postback === `${s.date}-${targetParts.hour}-${targetParts.minute}-00` && s.comment === plan.comment && s.account === account &&
      s.orderKey === arg.order.key && s.orderURL === arg.order.url && s.product === plan.notice_workflow.external_id && s.related === plan.related && s.operationKey === plan.operation_key,
      'The canonical ETA dispatch values changed. Nothing was submitted.');
  }
  must(plan.action === 'correction' || plan.eta_review?.target === plan.target || targetHour === 17 && targetMinute === 0, 'Automatic ETA updates must use 5 PM Eastern.');
  const formReady = (ok, message) => { if (!ok) throw Object.assign(new Error(message), { formLoading: true }); };
  const formFields = () => {
    const p = $(popup); formReady(visible(p), 'The Add Reminder form did not finish loading.');
    const radios = all('input[type="radio"]', p).filter(r => [...r.labels || []].some(l => text(l) === 'ETA'));
    formReady(radios.length, 'The ETA option did not finish loading.');
    const radio = one(radios, 'The ETA option is ambiguous.');
    // Match the rendered textbox, including HTML's default text type. Telerik
    // uses both table and lightweight wrappers and can repaint after ETA/time
    // selection. Hidden client-state/helper inputs are never writable targets.
    const pickers = all('table[summary="RadDatePicker"], [aria-label="RadDatePicker"], .RadPicker', p);
    const dates = [...new Set(pickers.flatMap(t => all('input', t)))].filter(e => e.type === 'text' && visible(e) &&
      !e.closest('[aria-hidden="true"]') && [...e.getClientRects()].some(r => r.width > 0 && r.height > 0));
    formReady(dates.length, 'The ETA date field did not become available. No update was sent.');
    const date = one(dates, 'More than one ETA date field is visible. No update was sent.');
    const desc = $(description); formReady(desc && p.contains(desc) && visible(desc), 'The ETA comment field did not finish loading.');
    must(desc.maxLength < 0 || desc.maxLength >= plan.comment.length, 'The comment exceeds the limit on the TitleVision form. Shorten the situation note before saving.');
    const adds = buttons(/^Add(?: Reminder)?$/i, p);
    must(!buttons(/^(?:Update(?: Reminder)?|Save(?: Changes)?)$/i, p).length, 'Expected a new Add Reminder form. Existing reminders will not be edited.');
    formReady(adds.length, 'The Add Reminder button did not become available.');
    const add = one(adds, 'The Add Reminder button is ambiguous.');
    formReady(!date.disabled && !date.readOnly && !radio.disabled && !desc.disabled && !desc.readOnly, 'The ETA form is still disabled or read-only. No update was sent.');
    return { p, radio, date, desc, add };
  };
  const readyForm = async () => {
    let previous, issue;
    try {
      return await wait(() => {
        if (window.Sys?.WebForms?.PageRequestManager?.getInstance?.()?.get_isInAsyncPostBack()) {
          previous = null;
          return false;
        }
        let current;
        try { current = formFields(); } catch (e) { if (!e.formLoading) throw e; issue = e; previous = null; return false; }
        const stable = previous && Object.keys(current).every(key => current[key] === previous[key]);
        previous = current; return stable && current;
      }, 'The ETA form kept changing. No update was sent.', 5000);
    } catch (e) { if (e.message === 'The ETA form kept changing. No update was sent.' && issue) throw issue; throw e; }
  };
  const pickerFor = date => {
    if (!date.id.endsWith('_rdpETADate_dateInput')) return null;
    const picker = typeof window.$find === 'function' && window.$find(date.id.replace(/_dateInput$/, ''));
    must(picker && typeof picker.get_selectedDate === 'function' && typeof picker.set_selectedDate === 'function' &&
      typeof picker.get_textBox === 'function' && picker.get_textBox() === date, 'The ETA picker has not initialized. No update was sent.');
    return picker;
  };
  const settledPicker = async () => {
    let previous, signature = '', stableSince = 0;
    return wait(() => {
      // A date selection can schedule an ASP.NET refresh/default-time reset.
      // Stable nodes alone do not mean the selected value has finished changing.
      const request = window.Sys?.WebForms?.PageRequestManager?.getInstance?.();
      if (request?.get_isInAsyncPostBack()) { previous = null; stableSince = 0; return false; }
      let f;
      try { f = formFields(); } catch (e) { if (!e.formLoading) throw e; previous = null; stableSince = 0; return false; }
      const picker = pickerFor(f.date);
      const next = JSON.stringify([f.date.value, picker?.get_selectedDate()?.getTime(), picker?.get_dateInput?.()?.get_selectedDate?.()?.getTime()]);
      if (f.date !== previous || next !== signature) { previous = f.date; signature = next; stableSince = Date.now(); }
      return Date.now() - stableSince >= 1000 && f;
    }, 'TitleVision kept resetting the ETA picker. No update was sent.', 10000);
  };
  const dateMatches = date => {
    const picker = pickerFor(date);
    const expected = plan.date.split('/').map(Number);
    if (picker) {
      // Telerik's display format can omit the time when blurred. Read the
      // selected value, never infer an approved time from date-only text.
      const selected = picker.get_selectedDate(), input = picker.get_dateInput?.()?.get_selectedDate?.();
      const matches = value => value && value.getFullYear() === expected[2] && value.getMonth() === expected[0] - 1 &&
        value.getDate() === expected[1] && value.getHours() === targetHour && value.getMinutes() === targetMinute && value.getSeconds() === 0;
      const shown = date.value.trim().replace(/\s+/g, ' ').match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?: (\d{1,2}):(\d{2})(?::00)? (AM|PM))?$/i);
      return shown && +shown[1] === expected[0] && +shown[2] === expected[1] && +shown[3] === expected[2] && (!shown[4] || shownTimeMatches(shown)) && matches(selected) && matches(input);
    }
    const normalized = date.value.trim().replace(/\s+/g, ' ').match(/^(\d{1,2})\/(\d{1,2})\/(\d{4}) (\d{1,2}):(\d{2})(?::00)? (AM|PM)$/i);
    return normalized && +normalized[1] === expected[0] && +normalized[2] === expected[1] && +normalized[3] === expected[2] && shownTimeMatches(normalized);
  };
  const shownTimeMatches = value => +value[4] >= 1 && +value[4] <= 12 && +value[4] % 12 + (value[6].toUpperCase() === 'PM' ? 12 : 0) === targetHour && +value[5] === targetMinute;
  const checkReminderBinding = () => {
    const action = plan.notice_workflow.alarm_action || '';
    const binding = action.match(/AddWorkFlowReminder\(\s*'(\d+)'\s*,\s*'(\d+)'\s*,\s*'(\d+)'\s*\)/);
    if (!binding) {
      must(!plan.notice_workflow.alarm_id?.endsWith('_imgAddRemider'), 'The product clock action changed. No update was sent.');
      return;
    }
    for (const [i, field] of ['hdnOrderContextId', 'hdnWFId', 'hdnProduct'].entries()) {
      const control = $(C + 'ucReminders_' + field);
      must(control && control.value === binding[i + 1], 'The ETA form is attached to a different product. No update was sent.');
    }
    // TitleVision can label an existing-record editor "Add Reminder". The
    // add-only adapter must validate record identity, not trust that label.
    const editId = $(C + 'ucReminders_hdnEditReminderId');
    must(editId && editId.value === '0', 'TitleVision opened an existing reminder for editing. No update was sent.');
  };
  const checkFields = () => {
    checkLiveProductPolicy(readProducts());
    readAccount(); identity(); const f = formFields();
    checkReminderBinding();
    must(dateMatches(f.date), `TitleVision changed the ETA date/time: expected ${plan.date} ${targetTime}; found "${f.date.value.trim().slice(0, 60) || 'blank'}".`);
    if (pickerFor(f.date)) {
      // RadDateInput posts these wall-clock strings, not the selected Date's
      // UTC instant. Validate the actual serialized fields as well as the UI.
      const stateControl = document.getElementById(f.date.id + '_ClientState');
      let state; try { state = JSON.parse(stateControl?.value || 'null'); } catch {}
      const expected = `${targetParts.year}-${targetParts.month}-${targetParts.day}-${targetParts.hour}-${targetParts.minute}-00`;
      must(state && state.validationText === expected && state.valueAsString === expected && state.enabled === true,
        'The ETA picker serialized a different date/time. Nothing was submitted.');
      const validation = document.getElementById(f.date.id.replace(/_dateInput$/, ''));
      // This is RadDateTimePicker, whose owner input posts the full timestamp
      // (captured on TitleVision as yyyy-MM-dd-HH-mm-ss), not RadDatePicker's
      // date-only value. Compare the actual wire contract including the time.
      must(validation?.value === expected, 'The posted ETA timestamp differs from the approved date/time. Nothing was submitted.');
    }
    must(f.desc.value === plan.comment, `TitleVision changed the ETA comment after filling it: expected ${plan.comment.length} characters; found ${f.desc.value.length} ("${f.desc.value.slice(0, 60)}").`);
    must(f.radio.checked, 'TitleVision switched the reminder type away from ETA.');
    must(same(readProducts(), arg.workflows), 'The product table changed before saving.');
    must(same(readReminders(), arg.reminders), 'Existing reminders changed before saving.');
    // Initial notices can still be approved with exact manual/Excel wording.
    // Compare against the real preview notes, in both workflows. An initial
    // notice never relies on notes that were explicitly unavailable at preview.
    const checkNotes = plan.reason || ['custom', 'excel', 'manual'].includes(plan.comment_review?.type);
    if (checkNotes && !(plan.action === 'initial' && plan.notes_issue)) must(same(readNotes(), plan.notes_snapshot), 'Order comments changed before saving.');
    must(Date.now() - plan.scanned_at <= 1800000 && Date.now() >= plan.scanned_at && plan.target > Date.now(), 'This preview expired.');
    return f;
  };
  if (command === 'prepare') {
    checkLiveProductPolicy(readProducts());
    must(same(readProducts(), arg.workflows) && same(readReminders(), arg.reminders), 'The live order changed before opening its clock.');
    const id = plan.notice_workflow.alarm_id, clock = document.getElementById(id);
    must(id && clock && clock.title === 'Add Reminder', 'The destination clock is unavailable.');
    checkLease(); clock.click(); await wait(() => visible($(popup)), 'The Add Reminder form did not open.');
    // ETA selection may itself enable or create the picker, so do not wait for
    // an editable date field before selecting the reminder type.
    const eta = await wait(() => {
      const p = $(popup); if (!visible(p)) return false;
      const radios = all('input[type="radio"]', p).filter(r => [...r.labels || []].some(l => text(l) === 'ETA'));
      must(radios.length <= 1, 'The ETA option is ambiguous.');
      return radios[0] && !radios[0].disabled && radios[0];
    }, 'The ETA option did not become available.', 5000);
    checkLease(); if (!eta.checked) eta.click();
    const f = await readyForm();
    checkReminderBinding();
    const fill = (el, value) => { checkLease(); el.focus(); Object.getOwnPropertyDescriptor(el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value').set.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); el.blur(); };
    console.debug('[Pace ETA]', { at: new Date().toISOString(), stage: 'typing', target: plan.target, input: plan.eta_input.input });
    const picker = pickerFor(f.date);
    if (picker) {
      const [month, day, year] = plan.date.split('/').map(Number);
      // The site labels this control Eastern. Supply its wall-clock components,
      // not a UTC instant shifted by the browser's local timezone.
      checkLease(); picker.set_selectedDate(new Date(year, month - 1, day, targetHour, targetMinute, 0, 0));
      await settledPicker();
    } else {
      fill(f.date, plan.date);
    }
    // Select the time AFTER the date/default-time handler has finished. Setting
    // both at once can appear correct briefly, then revert to the site's 9 AM.
    const dated = await readyForm();
    if (picker && targetMinute !== 0) {
      // The live popup lists whole hours only. Its public time-view API accepts
      // reviewed minute values and raises the same time-selection events. Use
      // it only after DateSelected has finished applying the site's 9 AM default.
      const currentPicker = pickerFor(dated.date), timeView = currentPicker.get_timeView?.();
      must(timeView && typeof timeView.setTime === 'function', 'This ETA picker does not support the selected minutes. No update was sent.');
      const [month, day, year] = plan.date.split('/').map(Number);
      checkLease(); timeView.setTime(targetHour, targetMinute, 0, new Date(year, month - 1, day, targetHour, targetMinute, 0, 0));
    } else {
      checkLease(); one(all('a', dated.p).filter(a => visible(a) && /Open the time view popup\./i.test(a.title || a.getAttribute('aria-label') || text(a))), 'The visible ETA time picker is unavailable or ambiguous.').click();
      const time = await wait(() => {
        const times = all('a').filter(a => visible(a) && text(a).replace(/^0/, '') === targetTime);
        must(times.length <= 1, `More than one ${targetTime} time option is visible.`); return times[0];
      }, `${targetTime} is unavailable in the ETA time picker. No update was sent.`); checkLease(); time.click();
    }
    const timed = picker ? await settledPicker() : await readyForm();
    fill(timed.desc, plan.comment);
    // Commit the date input's current wall-clock value to Telerik's posted
    // ClientState using its own API. Never rewrite its hidden fields by hand.
    const dateInput = pickerFor(timed.date)?.get_dateInput?.();
    if (typeof dateInput?.updateClientState === 'function') { checkLease(); dateInput.updateClientState(); }
    await wait(() => dateMatches(formFields().date), `TitleVision did not retain the planned ETA at ${targetTime}. No update was sent.`, 5000);
    checkFields(); return true;
  }
  if (command === 'submit') { await readyForm(); const f = checkFields(); checkLease(); submitAttempted = true; f.add.click(); return { clicked: true }; }
  throw new Error('Unsupported page operation.');
  } catch (e) {
    // A failed check is safe to retry only when this invocation never clicked Add.
    if (command === 'submit' && !submitAttempted) return { not_submitted: true, error: e.message || 'The form could not be checked.' };
    // Chromium can omit a rejected injected promise's error from InjectionResult.
    // Return a serializable failure so the worker retains the actual reason.
    // This is not a retry signal, including when an Add click already occurred.
    if (serializeErrors) return { __pace_page_error: true, command, message: String(e?.message || 'The page operation failed.').slice(0, 2000), ...(e.code === 'PACE_COMMAND_EXPIRED' ? { code: e.code, stage } : e.code === 'TV_QUEUE_ALERT' ? { code: e.code } : {}) };
    throw e;
  }
  };
  try {
    const value = await execute();
    return arg.attempt ? { attempt: arg.attempt, value } : value;
  } finally { if (channel) document.removeEventListener(channel, onWake); }
}
