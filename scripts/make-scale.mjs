#!/usr/bin/env node
// Generate deterministic, self-contained directory-scale fixtures.
// Usage: node make-scale.mjs <v1-dir> <v2-dir> <count>

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const [v1Arg, v2Arg, countArg] = process.argv.slice(2);
if (!v1Arg || !v2Arg) {
  console.error('usage: make-scale.mjs <v1-dir> <v2-dir> [count]');
  process.exit(2);
}
const count = Number(countArg ?? 1200);
if (!Number.isInteger(count) || count < 10) {
  console.error('count must be an integer >= 10');
  process.exit(2);
}

for (const dir of [v1Arg, v2Arg]) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(path.join(dir, 'files'), { recursive: true });
}

for (let i = 0; i < count; i++) {
  const id = String(i).padStart(6, '0');
  writeFileSync(path.join(v1Arg, 'files', `file-${id}.txt`), `baseline-${i}-${'a'.repeat(12)}\n`);
  // The new baseline changes every generated path. Rebase must still avoid
  // scanning these records when the workspace has only a few edits.
  writeFileSync(path.join(v2Arg, 'files', `file-${id}.txt`), `upstream-${i}-${'b'.repeat(12)}\n`);
}

console.log(JSON.stringify({ v1: v1Arg, v2: v2Arg, count }));
