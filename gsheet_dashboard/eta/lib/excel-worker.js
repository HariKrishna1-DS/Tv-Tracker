import { decodeWorkbook } from './excel.js';
self.onmessage = async ({ data }) => {
  try {
    const workbook = await decodeWorkbook(data.bytes, data.filename, { expectedRows: data.expectedRows, onProgress: (phase, percent) => self.postMessage({ phase, percent }) });
    self.postMessage({ workbook });
  } catch (error) { self.postMessage({ error: error.message || 'Unable to read this workbook.' }); }
};
