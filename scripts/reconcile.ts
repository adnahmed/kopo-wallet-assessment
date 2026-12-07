import { readFile } from 'node:fs/promises';
import { reportSchema } from '../src/schema.js';

const file = process.argv[2] ?? 'examples/provider-report.json';
const base = process.argv[3] ?? 'http://127.0.0.1:3000';
const target = new URL('/reconciliation', base);
if (!['localhost', '127.0.0.1', '[::1]'].includes(target.hostname))
  throw new Error('This demo CLI only sends reports to loopback addresses');
const report = reportSchema.parse(JSON.parse(await readFile(file, 'utf8')));
const response = await fetch(target, { method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(report), signal: AbortSignal.timeout(5000) });
const text = await response.text();
if (!response.ok) throw new Error('Reconciliation failed: ' + response.status + ' ' + text);
console.log(JSON.stringify(JSON.parse(text), null, 2));
