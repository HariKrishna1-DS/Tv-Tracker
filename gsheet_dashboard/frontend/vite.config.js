import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { cpSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';

// Keep the reviewed workbook worker and pinned SheetJS bytes intact.
const etaPanel = {
  name: 'eta-panel',
  writeBundle({dir}) {
    const source = fileURLToPath(new URL('../eta/', import.meta.url));
    const privateFiles = new Set(['session.js','background.js','worker.js','journal.js','engine.js','site.js','save-watch.js','page.js','page-wake.js','.gitattributes']);
    cpSync(source, dir + '/eta', {recursive:true, filter: path => !privateFiles.has(basename(path))});
  },
};
export default defineConfig({
  plugins: [react(), etaPanel],
  server: { proxy: { '/api': 'http://127.0.0.1:8510' } },
  build: {rollupOptions: {output: {manualChunks(id) {
    if (id.includes('node_modules') && /[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id)) return 'react';
    if (id.includes('node_modules') && /recharts|d3-|victory-vendor/.test(id)) return 'charts';
  }}}},
});
