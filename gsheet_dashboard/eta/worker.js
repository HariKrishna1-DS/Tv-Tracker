import { createInterface } from 'node:readline';
import { session } from './session.js';

// Stdout is reserved for the private, line-delimited host protocol.
console.log = console.debug = console.info = console.error;
let controller;
let capturing = false;
let clarificationCheck;
let lastActivity = Date.now();
const send = message => process.stdout.write(JSON.stringify(message) + '\n');

async function handle({ id, kind, data, target }) {
  if (kind !== 'preview-if-idle' && (kind !== 'eta' || !['state','compatibility','updates-check'].includes(data?.type))) {
    lastActivity = Date.now();
  }
  try {
    let result;
    if (kind === 'capture') {
      if (capturing) throw Error('Capture already in progress.');
      capturing = id;
      try { result = await session.captureRows(); }
      finally { capturing = false; }
    } else if (kind === 'clarifications') {
      if (clarificationCheck) throw Error('A clarification check is already running.');
      const controller = new AbortController();
      clarificationCheck = { id, controller };
      try {
        const { checkClarifications } = await import('./clarifications.js');
        result = await checkClarifications(data, controller.signal);
      } finally {
        clarificationCheck = null;
      }
    } else if (kind === 'cancel') {
      if (target === clarificationCheck?.id) clarificationCheck.controller.abort();
      if (target === capturing) session.cancelCapture();
      return;
    } else {
      controller ||= await import('./background.js');
      if (kind === 'preview-if-idle') {
        result = await controller.previewIfIdle(data);
        if (result === 'started') lastActivity = Date.now();
      } else if (kind === 'restore') {
        await controller.restoreHistory(data);
        result = true;
      } else if (kind === 'eta') {
        result = await controller.dispatch(data);
      } else throw Error('Unknown worker command.');
    }
    send({ id, result });
  } catch (error) {
    send({ id, error: error.message });
  }
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', line => handle(JSON.parse(line)));
input.on('close', async () => {
  clarificationCheck?.controller.abort();
  await session.close().catch(() => {});
  controller?.close();
  process.exit(0);
});
setInterval(() => {
  if (capturing || controller?.busy()) lastActivity = Date.now();
  if (Date.now() - lastActivity > 30 * 60 * 1000) session.close().catch(() => {});
}, 60000).unref();
