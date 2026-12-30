import {fileURLToPath} from 'node:url';
import {build} from '../gsheet_dashboard/frontend/node_modules/vite/dist/node/index.js';
const path=rel=>fileURLToPath(new URL(rel,import.meta.url));
await build({configFile:false,root:path('./'),base:'./',envFile:false,
  resolve:{alias:Object.fromEntries(['react','react-dom','lucide-react'].map(name=>[name,path('../gsheet_dashboard/frontend/node_modules/'+name)]))},
  build:{outDir:path('./dist'),emptyOutDir:true}
});
