// Node ESM loader hook so worker.js (which does `import x from './x.json'` - fine for
// wrangler/esbuild) can be imported unchanged under `node --test`.
// Production code is NOT modified for the sake of tests.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export async function load(url, context, nextLoad) {
  if (url.startsWith('file:') && url.endsWith('.json') && !context.importAttributes?.type) {
    const text = await readFile(fileURLToPath(url), 'utf8');
    return { format: 'module', source: `export default ${text};`, shortCircuit: true };
  }
  return nextLoad(url, context);
}
