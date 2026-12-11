// Explicit cross-platform discovery: helper modules are not counted as tests.
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const project = fileURLToPath(new URL('../', import.meta.url));
function discover(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...discover(fullPath));
    else if (/\.test\.(?:js|mjs)$/.test(entry.name)) files.push(fullPath);
  }
  return files;
}
const files = ['test', 'scripts'].flatMap(directory => discover(path.join(project, directory))).sort();
if (!files.length) throw new Error('No tests discovered; refusing an empty successful run.');
console.log(`Running all ${files.length} test files; synthetic fixtures only.`);
const result = spawnSync(process.execPath, ['--test', ...process.argv.slice(2), ...files], { cwd: project, stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
