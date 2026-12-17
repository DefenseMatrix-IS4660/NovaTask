// Runs every test file under the current package's tests/ folder that uses node:test, so a new
// test file is picked up without editing package.json. Used by "npm test" in backend and frontend.
// Files that do not use node:test are listed and skipped: for example backend/tests/auth.test.js
// is a manual script that connects to the database in backend/.env and deletes records there.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const findTestFiles = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      return findTestFiles(path);
    }
    return /\.test\.[cm]?js$/.test(entry.name) ? [path] : [];
  });

const files = findTestFiles('tests').sort();
const usesNodeTest = (file) => /from\s+['"]node:test['"]/.test(readFileSync(file, 'utf8'));
const runnable = files.filter(usesNodeTest);

for (const file of files.filter((f) => !usesNodeTest(f))) {
  console.log(`Skipped, does not use node:test: ${file}`);
}
if (runnable.length === 0) {
  console.error('No node:test files found under tests/');
  process.exit(1);
}

const result = spawnSync(process.execPath, ['--test', ...runnable], { stdio: 'inherit' });
process.exit(result.status ?? 1);
