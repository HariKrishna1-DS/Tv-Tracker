const EXCEL_LIMITS = {fileBytes:10485760,expandedBytes:67108864,entryBytes:25165824,zipEntries:256};
const check=(ok,message)=>{if(!ok)throw new Error(message)}; const fail=message=>{throw new Error(message)};
export function preflightWorkbook(bytes, filename) {
  check(typeof filename === 'string' && /\.xlsx$/i.test(filename), 'Choose the .xlsx file downloaded from Pace. Other file types are not supported.');
  check(bytes instanceof Uint8Array && bytes.byteLength >= 22, 'The Excel file is empty or corrupted. Download a fresh workbook.');
  check(bytes.byteLength <= EXCEL_LIMITS.fileBytes, 'The Excel file is too large. The limit is 10 MB.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), length = bytes.byteLength;
  check(view.getUint32(0, true) === 0x04034b50, 'This is not a valid .xlsx workbook. Download a fresh workbook.');
  let end = -1;
  for (let p = length - 22; p >= Math.max(0, length - 65557); p--) if (view.getUint32(p, true) === 0x06054b50 && p + 22 + view.getUint16(p + 20, true) === length) { end = p; break; }
  check(end >= 0, 'The Excel ZIP directory is missing or corrupted.');
  const count = view.getUint16(end + 10, true), size = view.getUint32(end + 12, true), offset = view.getUint32(end + 16, true);
  check(!view.getUint16(end + 4, true) && !view.getUint16(end + 6, true) && count === view.getUint16(end + 8, true) && count > 0 && count <= EXCEL_LIMITS.zipEntries && offset + size === end, 'This workbook has an unsupported or oversized ZIP directory.');
  let cursor = offset, expanded = 0; const names = new Set(), entries = [], decoder = new TextDecoder('utf-8', { fatal: true });
  const extraFields = (start, size) => {
    const end = start + size;
    while (start < end) {
      check(start + 4 <= end, 'The Excel ZIP extra fields are corrupted.');
      const tag = view.getUint16(start, true), length = view.getUint16(start + 2, true);
      check(tag !== 1 && start + 4 + length <= end, 'ZIP64 or corrupted Excel entries are not supported.'); start += 4 + length;
    }
  };
  for (let i = 0; i < count; i++) {
    check(cursor + 46 <= end && view.getUint32(cursor, true) === 0x02014b50, 'The Excel ZIP directory is corrupted.');
    const flags = view.getUint16(cursor + 8, true), method = view.getUint16(cursor + 10, true), compressed = view.getUint32(cursor + 20, true), uncompressed = view.getUint32(cursor + 24, true), nameLength = view.getUint16(cursor + 28, true), extra = view.getUint16(cursor + 30, true), comment = view.getUint16(cursor + 32, true), local = view.getUint32(cursor + 42, true);
    check(!(flags & 0x2041) && [0, 8].includes(method) && !view.getUint16(cursor + 34, true), 'Encrypted or unsupported Excel files cannot be uploaded.');
    check(cursor + 46 + nameLength + extra + comment <= end && local + 30 <= offset, 'The Excel ZIP entry is corrupted.');
    let name; try { name = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLength)); } catch { fail('The Excel ZIP filename is invalid.'); }
    check(name && !names.has(name) && !name.includes('..') && !name.includes('\\') && !name.startsWith('/'), 'The Excel ZIP contains an invalid or duplicate entry.'); names.add(name);
    expanded += uncompressed;
    check(uncompressed <= EXCEL_LIMITS.entryBytes && expanded <= EXCEL_LIMITS.expandedBytes, 'The expanded workbook is too large to upload safely. Download a fresh Pace workbook.');
    check(view.getUint32(local, true) === 0x04034b50 && view.getUint16(local + 8, true) === method && view.getUint16(local + 6, true) === flags, 'The Excel ZIP local entry is corrupted.');
    const localName = view.getUint16(local + 26, true), localExtra = view.getUint16(local + 28, true), dataStart = local + 30 + localName + localExtra;
    check(dataStart + compressed <= offset && localName === nameLength, 'The Excel ZIP entry length is invalid.');
    check(bytes.subarray(local + 30, local + 30 + localName).every((b, j) => b === bytes[cursor + 46 + j]), 'The Excel ZIP entry name is inconsistent.');
    if (!(flags & 8)) check(view.getUint32(local + 18, true) === compressed && view.getUint32(local + 22, true) === uncompressed, 'The Excel ZIP size is inconsistent.');
    extraFields(cursor + 46 + nameLength, extra); extraFields(local + 30 + localName, localExtra);
    entries.push({ name, method, compressed, uncompressed, dataStart, crc: view.getUint32(cursor + 16, true) });
    cursor += 46 + nameLength + extra + comment;
  }
  check(cursor === end && names.has('[Content_Types].xml') && names.has('xl/workbook.xml'), 'This file is not a supported .xlsx workbook.');
  check(![...names].some(name => /vbaProject|externalLinks|embeddings/i.test(name)), 'Remove macros, external links, or embedded files before uploading the Pace workbook.');
  return entries;
}

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => { for (let i = 0; i < 8; i++) n = n & 1 ? 0xedb88320 ^ n >>> 1 : n >>> 1; return n >>> 0; });
export async function verifyZipContents(bytes, entries) {
  for (const entry of entries) {
    const input = bytes.subarray(entry.dataStart, entry.dataStart + entry.compressed); let size = 0, crc = 0xffffffff;
    const consume = chunk => {
      size += chunk.length; check(size <= entry.uncompressed && size <= EXCEL_LIMITS.entryBytes, 'The expanded workbook exceeds its declared size. Download a fresh Pace workbook.');
      for (const byte of chunk) crc = CRC_TABLE[(crc ^ byte) & 255] ^ crc >>> 8;
    };
    if (entry.method === 0) consume(input);
    else {
      let reader;
      try {
        check(typeof DecompressionStream === 'function', 'This browser cannot safely read this workbook. Update Microsoft Edge and try again.');
        reader = new Blob([input]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
        while (true) { const { value, done } = await reader.read(); if (done) break; consume(value); }
      } catch (error) {
        if (reader) await reader.cancel().catch(() => {});
        fail(/expanded workbook|Update Microsoft Edge/.test(error.message) ? error.message : 'The Excel file contains corrupted compressed data. Download a fresh workbook.');
      }
    }
    check(size === entry.uncompressed && ((crc ^ 0xffffffff) >>> 0) === entry.crc, 'The Excel file has a corrupted size or checksum. Download a fresh workbook.');
  }
}
