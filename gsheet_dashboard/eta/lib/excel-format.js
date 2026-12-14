// SheetJS CE writes values and column sizes, but does not serialize arbitrary
// cell styles or freeze panes. Format only our own freshly generated OOXML;
// uploaded workbooks still pass the bounded ZIP decoder in excel.js.
const MAIN = 'Orders', SUSPENDED = 'Workflow Suspended';
const EDIT = 'ETA Comment';
const encoder = new TextEncoder(), decoder = new TextDecoder();

export function columnWidth(header) {
  if (header === 'Order No') return 26;
  if (header === 'Product Type') return 24;
  if (header === 'Why flagged') return 31;
  if (header === 'ETA Date' || header === 'ETA Time') return 16;
  if (header === 'ETA Comment') return 64;
  if (header === 'State') return 9;
  if (header === 'County') return 22;
  if (header === 'Target ETA (Eastern)') return 25;
  if (/ETA comment/.test(header)) return 44;
  if (header === 'Instructions') return 108;
  if (header === 'Value') return 86;
  if (/notes|reminders|explanation|Queue comment/i.test(header)) return 62;
  if (header === 'Field') return 34;
  if (/key|URL/.test(header)) return 42;
  if (/arrival|ETA|SLA|user|Borrower|destination|reason/i.test(header)) return 27;
  return 22;
}

export function rowHeight(headers, row) {
  const lines = Math.max(1, ...row.map((value, index) => {
    if (/key|URL/.test(headers[index])) return 1;
    const width = columnWidth(headers[index]) - 3;
    return String(value ?? '').split('\n').reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / width)), 0);
  }));
  return Math.min(390, Math.max(34, lines * 14 + 12));
}

const font = color => `<font><sz val="10"/><color rgb="FF${color}"/><name val="Arial"/><family val="2"/></font>`;
const fill = color => `<fill><patternFill patternType="solid"><fgColor rgb="FF${color}"/><bgColor indexed="64"/></patternFill></fill>`;
const xf = (fontId, fillId, borderId = 0, horizontal = 'left', numFmt = 0, unlocked = false) => `<xf numFmtId="${numFmt}" fontId="${fontId}" fillId="${fillId}" borderId="${borderId}" xfId="0" applyNumberFormat="1" applyProtection="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="${horizontal}" vertical="top" wrapText="1"/><protection locked="${unlocked ? 0 : 1}"/></xf>`;
const STYLES = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
  '<numFmts count="2"><numFmt numFmtId="164" formatCode="mm/dd/yyyy"/><numFmt numFmtId="165" formatCode="h:mm AM/PM"/></numFmts>' +
  `<fonts count="4">${font('202322')}${font('FFFFFF')}${font('0F6E56')}${font('6D6F6E')}</fonts>` +
  `<fills count="6"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>${fill('0F6E56')}${fill('F4F6F5')}${fill('E5F3EB')}${fill('FFF2DC')}</fills>` +
  '<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border><left/><right style="hair"><color rgb="FFFFFFFF"/></right><top/><bottom/><diagonal/></border></borders>' +
  '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
  `<cellXfs count="11">${xf(0, 0)}${xf(1, 2, 1, 'center')}${xf(0, 3)}${xf(2, 4, 0, 'left', 0, true)}${xf(2, 4, 1, 'center')}${xf(0, 5)}${xf(3, 3)}${xf(2, 4, 0, 'left', 164, true)}${xf(2, 4, 0, 'left', 165, true)}${xf(3, 3, 0, 'left', 164)}${xf(3, 3, 0, 'left', 165)}</cellXfs>` +
  '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles><dxfs count="0"/><tableStyles count="0"/></styleSheet>';

export function formatWorkbook(bytes, model, XLSX) {
  const archive = XLSX.CFB.read(bytes, { type: 'array' });
  const get = path => {
    const entry = XLSX.CFB.find(archive, 'Root Entry/' + path);
    if (!entry) throw new Error('The Excel workbook could not be formatted. Download again.');
    return decoder.decode(entry.content);
  };
  const put = (path, value) => XLSX.CFB.utils.cfb_add(archive, 'Root Entry/' + path, encoder.encode(value));
  put('xl/styles.xml', STYLES);
  const editableRows = new Set(model.entries.filter(e => e.editable).map(e => e.id));
  model.sheets.forEach((sheet, index) => {
    const path = `xl/worksheets/sheet${index + 1}.xml`;
    let xml = get(path);
    const table = !['Read me', 'Pace preview'].includes(sheet.name), first = index === 0;
    const view = `<sheetViews><sheetView workbookViewId="0" showGridLines="0"${first ? ' tabSelected="1"' : ''}>` +
      (table ? '<pane xSplit="2" ySplit="1" topLeftCell="C2" activePane="bottomRight" state="frozen"/><selection pane="bottomRight" activeCell="C2" sqref="C2"/>' : '<selection activeCell="A1" sqref="A1"/>') + '</sheetView></sheetViews>';
    xml = xml.replace(/<sheetViews>[\s\S]*?<\/sheetViews>/, view);
    xml = xml.replace(/<c\b([^>]*?)\br="([A-Z]+)(\d+)"([^>]*)>/g, (tag, before, letters, number, after) => {
      const column = XLSX.utils.decode_col(letters), row = Number(number) - 2, header = sheet.headers[column];
      const editable = sheet.name === MAIN && editableRows.has(sheet.rows[row]?.[sheet.headers.indexOf('Product key')]);
      let style = row < 0 ? (header === EDIT && sheet.name === MAIN ? 4 : 1) : row % 2 ? 2 : 0;
      if (row >= 0 && header === EDIT) style = editable ? 3 : 6;
      if (row >= 0 && header === 'ETA Date') style = editable ? 7 : 9;
      if (row >= 0 && header === 'ETA Time') style = editable ? 8 : 10;
      if (row >= 0 && sheet.name === SUSPENDED && ['Task Status', 'Why flagged'].includes(header)) style = 5;
      return `<c${before}r="${letters}${number}"${after.replace(/\s+s="\d+"/, '')} s="${style}">`;
    });
    if (sheet.name === MAIN && sheet.rows.length && model.entries.some(entry => entry.editable)) {
      const column = XLSX.utils.encode_col(sheet.headers.indexOf(EDIT)), range = `${column}2:${column}${sheet.rows.length + 1}`;
      const dateColumn = XLSX.utils.encode_col(sheet.headers.indexOf('ETA Date')), timeColumn = XLSX.utils.encode_col(sheet.headers.indexOf('ETA Time'));
      const validation = `<dataValidations count="3"><dataValidation type="textLength" operator="between" allowBlank="1" showInputMessage="1" showErrorMessage="1" errorStyle="stop" promptTitle="Edit your update" prompt="Edit the green ETA Date, ETA Time and Comment cells. Times are Eastern. Save and upload to review before approval." errorTitle="Comment required" error="Enter 1 to 1000 characters. Pace checks all rows again on upload." sqref="${range}"><formula1>1</formula1><formula2>1000</formula2></dataValidation><dataValidation type="date" operator="between" allowBlank="1" showErrorMessage="1" sqref="${dateColumn}2:${dateColumn}${sheet.rows.length + 1}"><formula1>1</formula1><formula2>2958465</formula2></dataValidation><dataValidation type="time" operator="between" allowBlank="1" showErrorMessage="1" sqref="${timeColumn}2:${timeColumn}${sheet.rows.length + 1}"><formula1>0</formula1><formula2>0.999999</formula2></dataValidation></dataValidations>`;
      xml = xml.replace(/(<ignoredErrors>|<\/worksheet>)/, validation + '$1');
    }
    if (table) xml = xml.replace('</sheetData>', '</sheetData><sheetProtection sheet="1" objects="1" scenarios="1" autoFilter="0" selectLockedCells="0" selectUnlockedCells="0"/>');
    put(path, xml);
  });
  const workbook = get('xl/workbook.xml');
  put('xl/workbook.xml', workbook.replace('<sheets>', '<bookViews><workbookView activeTab="0" firstSheet="0"/></bookViews><sheets>'));
  return new Uint8Array(XLSX.CFB.write(archive, { type: 'array', fileType: 'zip', compression: true }));
}
