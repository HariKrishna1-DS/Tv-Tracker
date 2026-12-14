import { etaFields } from '../eta/lib/eta.js';
import { orderKey, related, savedExactly, dateText, queueEtaTime } from '../eta/lib/rules.js';
import { blocked } from '../eta/lib/journal.js';
import { Site } from '../eta/lib/site.js';
export const NOW = Date.parse('2026-09-23T10:00:00-04:00');
export async function fixture(mode = 'sla') {
  const order = { number: 'TPS-TEST-001', product: 'Full Title', arrival: '09/10/2026 10:20 AM', url: 'https://tv.datatracetitle.com/OrderOverview.aspx?PublicOrderId=11111111-1111-1111-1111-111111111111', eta_comment: mode === 'sla' ? 'Prior search required' : '', mode: mode === 'ground' ? 'Ground' : 'Online', state: 'NJ', county: 'Passaic', client: 'TELSIX', task_status: 'Available', sla_expiration: '-1d 0m', sla_red: true, eta_red: mode === 'sla', eta_due: '' };
  order.key = await orderKey(order);
  const w = { product: 'Full Title', external_id: 'P-001', arrival: order.arrival, sla: mode === 'sla' ? '09/22/2026 01:00 PM [NB]' : '09/29/2026 01:00 PM [NB]', alarm_id: 'alarm1', alarm_action: "openReminder('wf1')", public_id: 'wf1', completed: '', delivered: '', cancelled: '', suspended: '' };
  const reminders = mode === 'sla' ? [{ due: '09/22/2026 05:00 PM', description: '(ETA) Additional historical record review is required.', related: related(w), edit_id: 'edit1', edit_href: '#edit' }] : [];
  return { order, account: 'Tester', snapshot: { workflows: [w], reminders, notes: [], notes_issue: '' } };
}
export class FakeJournal {
  constructor() { this.records = []; }
  async all() { return structuredClone(this.records); }
  async reserve(p) { if (blocked(this.records, p)) return false; this.records.push({ key: p.operation_key, order_key: p.order.key, order_url: p.order.url, number: p.order.number, product: p.workflow.product, arrival: p.order.arrival, account: p.account, mode: p.mode, sla: p.workflow.sla, eta: p.target, status: 'submitting', updated: new Date(NOW).toISOString(), detail: '', comment: p.comment, reason: p.reason, policy: p.policy || 'ground', before: p }); return true; }
  async record(key, status, detail, evidence = {}) { Object.assign(this.records.find(r => r.key === key), { status, detail, queuePending: false, verificationPending: status === 'uncertain', ...evidence }); }
}
export class FakeSite {
  constructor(f) { Object.assign(this, structuredClone(f)); this.orders = [this.order]; this.clicks = 0; this.opens = 0; this.cancelled = false; this.confirmSave = true; }
  async queue() { return { account: this.account, orders: structuredClone(this.orders), rawTotal: this.orders.length }; }
  async inspect() { this.opens++; if (this.inspectHook) await this.inspectHook(); return structuredClone(this.snapshot); }
  async prepare(plan) { this.plan = plan; if (this.prepareHook) await this.prepareHook(); }
  async recheckStatus(plan) { if (this.recheckStatusHook) await this.recheckStatusHook(); return Site.prototype.recheckStatus.call(this, plan); }
  async submit() { this.clicks++; if (this.confirmSave) { this.snapshot.reminders.push({ due: etaFields(this.plan.target).input.replace(/ (\d):/, ' 0$1:'), description: '(ETA) ' + this.plan.comment, related: this.plan.related }); const order = this.orders.find(o => o.key === this.plan.order.key); order.eta_comment = this.plan.comment; order.eta_due = etaFields(this.plan.target).input.replace(/ (\d):/, ' 0$1:'); } if (this.submitHook) await this.submitHook(); }
  async verify(plan) { return savedExactly(this.snapshot.reminders, plan) && await this.verifyQueueETA(plan); }
  async verifyQueueETA(plan) { return this.orders.some(o => o.url === plan.order.url && o.product === plan.order.product && o.arrival === plan.order.arrival && o.eta_comment.startsWith(plan.comment.slice(0, 24)) && Math.abs(queueEtaTime(o.eta_due, plan.target) - plan.target) <= 60000); }
  async cancel() { this.cancelled = true; }
}

// Minimal read-only DOM fixture for the actual serialized page function.
export function pageFixture(f, due = '') {
  const C = '#ctl00_ContentPlaceHolder1_';
  const cell = innerText => ({ innerText, tagName: 'TD', querySelector: () => null });
  const headerValues = Array(20).fill('');
  Object.assign(headerValues, { 2: 'Product', 3: 'External Product Number', 7: 'Arrival Time', 9: 'Completed Time', 10: 'Delivery Time', 11: 'Cancelled Time', 13: 'SLA/NB' });
  const w = f.snapshot.workflows[0], values = Array(20).fill('');
  Object.assign(values, { 2: w.product, 3: w.external_id, 7: w.arrival, 13: w.sla });
  const workflowRow = { id: C.slice(1) + 'grdWorkflowInstances_ctl00__0', children: values.map(cell), querySelector: selector => selector.includes('Add Reminder') ? { id: 'alarm1', getAttribute: () => '' } : { value: 'wf1' } };
  const productTable = { querySelectorAll: selector => selector === 'thead th' ? headerValues.map(cell) : [workflowRow] };
  const reminder = f.snapshot.reminders[0];
  const reminderRow = { children: [due, '', '', reminder.description, '', reminder.related, '', ''].map(cell), closest: () => null, querySelectorAll: () => [] };
  const reminderPanel = { innerText: '', querySelectorAll: () => [reminderRow] };
  const elements = new Map([
    [C + 'grdWorkflowInstances_ctl00', productTable],
    [C + 'OrderWorkflowDetails1_pnlOrderDetailsHeader', { innerText: f.order.number }],
    [C + 'ucReminders_pnlReminder', reminderPanel],
  ]);
  const document = Object.assign(new EventTarget(), { body: { innerText: `You are currently logged in as ${f.account}. ` }, querySelector: selector => elements.get(selector) || null, querySelectorAll: () => [] });
  const location = { origin: 'https://tv.datatracetitle.com', pathname: '/OrderOverview.aspx', href: f.order.url };
  return { document, location, workflowRow, reminderRow };
}
