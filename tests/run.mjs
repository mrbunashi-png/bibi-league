/* يبني حزم السيرفر ببدائل خفيفة (بدون شبكة) ويشغّل كل الاختبارات. أي FAIL = فشل البناء. */
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
const here = resolve(import.meta.dirname);
const out = resolve(here, '.out');
rmSync(out, { recursive: true, force: true }); mkdirSync(out, { recursive: true });
const alias = { '@netlify/blobs': resolve(here, 'stubs/blobs.mjs'), '@netlify/identity': resolve(here, 'stubs/ident.mjs'), 'web-push': resolve(here, 'stubs/wp.mjs') };
const common = { bundle: true, platform: 'node', format: 'esm', alias, logLevel: 'error' };
await build({ ...common, entryPoints: [resolve(here, '../netlify/functions/api.mts')], outfile: resolve(out, 'api.bundle.mjs') });
await build({ ...common, entryPoints: [resolve(here, '../netlify/lib/backup.mts')], outfile: resolve(out, 'backup.bundle.mjs') });
await build({ ...common, entryPoints: [resolve(here, '../netlify/lib/notify.mts')], outfile: resolve(out, 'notify.bundle.mjs') });
let bad = 0;
for (const t of ['t_api', 't_notify', 't_wa', 't_year', 't_backup', 't_inbox_client']) {
  const r = spawnSync(process.execPath, [resolve(here, t + '.mjs')], { encoding: 'utf8' });
  const o = (r.stdout || '') + (r.stderr || '');
  const fails = (o.match(/^FAIL /gm) || []).length;
  console.log(`${t}: ${r.status === 0 && !fails ? 'OK' : 'FAILED'} (${(o.match(/^PASS /gm) || []).length} pass, ${fails} fail)`);
  if (r.status !== 0 || fails) { bad++; console.log(o.split('\n').filter(l => /^FAIL|Error/.test(l)).join('\n')); }
}
if (bad) { console.error('الاختبارات فشلت'); process.exit(1); }
console.log('كل الاختبارات نجحت');
