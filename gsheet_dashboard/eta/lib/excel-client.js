import { traceETA } from './eta.js';
export async function readExcelFile(file, expectedRows, progress) {
  const started = performance.now(); progress('Reading file', 5);
  const bytes = await file.arrayBuffer();
  traceETA('file-read', { durationMs: performance.now() - started, bytes: bytes.byteLength });
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./excel-worker.js', import.meta.url), { type: 'module' });
    const done = (error, workbook) => { clearTimeout(timer); worker.terminate(); error ? reject(new Error(error)) : resolve(workbook); };
    const timer = setTimeout(() => done('Excel processing timed out. Try a smaller review.'), 120000);
    worker.onerror = () => done('Excel could not be read. Reopen Pace and upload a fresh download.');
    worker.onmessage = ({ data }) => {
      if (data.error || data.workbook) done(data.error, data.workbook);
      else progress(data.phase, data.percent);
    };
    worker.postMessage({ bytes, filename: file.name, expectedRows }, [bytes]);
  });
}
