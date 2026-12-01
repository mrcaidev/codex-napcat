import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';

const staging = mkdtempSync('.dist-');
const previous = staging + '-previous';
try {
  for (const file of readdirSync('src').filter(name => name.endsWith('.ts'))) {
    const source = readFileSync(join('src', file), 'utf8');
    const javascript = stripTypeScriptTypes(source, { mode: 'strip' })
      .replace(/(from '\.\/[^']+)\.ts'/g, "$1.js'");
    writeFileSync(join(staging, file.replace(/\.ts$/, '.js')), javascript);
  }
  if (existsSync('dist')) renameSync('dist', previous);
  try { renameSync(staging, 'dist'); }
  catch (error) {
    if (existsSync(previous)) renameSync(previous, 'dist');
    throw error;
  }
  rmSync(previous, { recursive: true, force: true });
} finally {
  rmSync(staging, { recursive: true, force: true });
}
