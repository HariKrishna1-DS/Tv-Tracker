import test from 'node:test';
import assert from 'node:assert/strict';
import { createPreviewWorkbook, encodeWorkbook, decodeWorkbook, validateWorkbook, EXCEL_LIMITS } from '../eta/lib/excel.js';
import { makePlan } from '../eta/lib/rules.js';
import { fixture, NOW } from './fixtures.mjs';
import * as XLSX from '../eta/vendor/xlsx.mjs';

async function sample() {
  const f = await fixture('ground'), plan = await makePlan('ground', f.order, f.snapshot, f.account, NOW);
  const model = createPreviewWorkbook({ rows: [{ id: f.order.key, order: f.order, candidate: true, status: 'Proposed', plan }], account: f.account, mode: 'ground', previewId: 'bounded-workbook', revision: 1, createdAt: NOW });
  return { model, bytes: await encodeWorkbook(model) };
}
function changeXML(bytes, changes) {
  const archive = XLSX.CFB.read(bytes, { type: 'array' }), decoder = new TextDecoder(), encoder = new TextEncoder();
  for (const [path, change] of changes) {
    const entry = XLSX.CFB.find(archive, 'Root Entry/' + path);
    XLSX.CFB.utils.cfb_add(archive, 'Root Entry/' + path, encoder.encode(change(entry ? decoder.decode(entry.content) : '')));
  }
  return new Uint8Array(XLSX.CFB.write(archive, { type: 'array', fileType: 'zip', compression: true }));
}

test('A tiny workbook cannot allocate millions of blank cells through its declared dimension', async () => {
  const { bytes } = await sample();
  const sparse = changeXML(bytes, [['xl/worksheets/sheet1.xml', xml => xml.replace(/<dimension ref="[^"]*"\/>/, '<dimension ref="A1:FD15000"/>')]]);
  assert(sparse.length < 50000);
  await assert.rejects(decodeWorkbook(sparse, 'overformatted.xlsx'), /too many cells, including empty cells/);
});

test('Blank-cell allocation bounds accumulate across every worksheet', async () => {
  const { bytes } = await sample();
  const sparse = changeXML(bytes, [1, 2, 3].map(index => [`xl/worksheets/sheet${index}.xml`, xml => xml.replace(/<dimension ref="[^"]*"\/>/, '<dimension ref="A1:FD1100"/>')]));
  await assert.rejects(decodeWorkbook(sparse, 'many-sparse-sheets.xlsx'), /too many cells, including empty cells/);
});

test('Worker validation independently rejects huge empty-cell message payloads', async () => {
  const { model } = await sample(), rows = Array.from({ length: Math.floor(EXCEL_LIMITS.cells / EXCEL_LIMITS.columns) + 1 }, () => Array(EXCEL_LIMITS.columns).fill(''));
  const result = validateWorkbook(model, { sheets: [{ name: 'Orders', rows }] });
  assert.equal(result.valid, false); assert(result.errors.some(error => /too many cells, including empty cells/.test(error.message)));
});

test('A formula hidden outside the declared worksheet dimension cannot evade validation', async () => {
  const { bytes } = await sample();
  const hiddenFormula = changeXML(bytes, [['xl/worksheets/sheet1.xml', xml => xml.replace(/(<row\b[^>]*r="2"[^>]*>[\s\S]*?)(<\/row>)/, '$1<c r="EZ2"><f>1+1</f><v>2</v></c>$2')]]);
  await assert.rejects(decodeWorkbook(hiddenFormula, 'hidden-formula.xlsx'), /outside the declared worksheet range/);
});

test('Macros external workbook links and embedded files are rejected before parsing', async () => {
  const { bytes } = await sample();
  for (const name of ['xl/vbaProject.bin', 'xl/externalLinks/externalLink1.xml', 'xl/embeddings/extra.bin']) {
    const altered = changeXML(bytes, [[name, () => 'This unsupported payload must never reach SheetJS.']]);
    await assert.rejects(decodeWorkbook(altered, 'unsupported.xlsx'), /macros, external links, or embedded files/);
  }
});

test('Allowed literal formula-like comments and reordered context round-trip without changes', async () => {
  const { model, bytes } = await sample(), parsed = await decodeWorkbook(bytes, model.filename);
  const main = parsed.sheets.find(sheet => sheet.name === 'Orders'), commentColumn = main.rows[0].indexOf('ETA Comment');
  const comment = '=This is literal reviewed wording, not a spreadsheet formula.\nUnicode: café — 客户.';
  main.rows[1][commentColumn] = comment;
  for (const sheet of parsed.sheets.filter(sheet => ['Order details', 'Source fields'].includes(sheet.name))) sheet.rows = [sheet.rows[0], ...sheet.rows.slice(1).reverse()];
  const review = validateWorkbook(model, parsed);
  assert.equal(review.valid, true); assert.equal(review.entries[0].comment, comment);
});
