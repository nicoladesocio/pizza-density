import { readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

const slugs = readdirSync(HERE, { withFileTypes: true })
  .filter(d => d.isDirectory() && !d.name.startsWith('_') && !d.name.startsWith('.'))
  .filter(d => existsSync(join(HERE, d.name, 'index.js')))
  .map(d => d.name);

const requested = process.argv.slice(2);
const targets = requested.length ? requested : slugs;

for (const bad of requested) {
  if (!slugs.includes(bad)) {
    console.error(`unknown pipeline '${bad}'. available: ${slugs.join(', ') || '(none)'}`);
    process.exit(1);
  }
}

console.log(`refreshing: ${targets.join(', ')}\n`);
const failed = [];
for (const slug of targets) {
  console.log(`=== ${slug} ===`);
  const t0 = Date.now();
  try {
    const mod = await import(pathToFileURL(join(HERE, slug, 'index.js')).href);
    const pipeline = mod.default;
    if (!pipeline?.slug || typeof pipeline.refresh !== 'function') {
      throw new Error('pipeline must export default { slug, refresh(ctx) }');
    }
    if (pipeline.slug !== slug) throw new Error(`slug mismatch: dir '${slug}' exports '${pipeline.slug}'`);
    await pipeline.refresh({ log: console.log });
    console.log(`=== ${slug} ok in ${Math.round((Date.now() - t0) / 1000)}s ===\n`);
  } catch (e) {
    console.error(`=== ${slug} FAILED: ${e.message} ===\n`);
    failed.push(slug);
  }
}

if (failed.length) { console.error('failed: ' + failed.join(', ')); process.exit(1); }
console.log('all done.');