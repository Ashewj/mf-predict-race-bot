import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR || '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
const source = join(botDir, 'PREDICTED.json');
const destination = join(outputDir, 'PREDICTED.json');

let data;
let buf;
try {
  buf = readFileSync(source);
  data = JSON.parse(buf.toString('utf8'));
} catch (err) {
  process.stderr.write(`failed to read PREDICTED.json: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}

if (
  !data ||
  typeof data !== 'object' ||
  Array.isArray(data) ||
  typeof data.handle !== 'string' ||
  data.handle.length === 0 ||
  !data.order ||
  typeof data.order !== 'object' ||
  Array.isArray(data.order) ||
  !data.receipt ||
  typeof data.receipt !== 'object' ||
  Array.isArray(data.receipt)
) {
  process.stderr.write('invalid PREDICTED.json: expected handle string, order object and receipt object\n');
  process.exit(1);
}

mkdirSync(outputDir, { recursive: true });
writeFileSync(destination, buf);
process.stdout.write(`ready: wrote ${buf.length} bytes to ${destination}\n`);
