import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('an old package snapshot fails the check, judged by its oldest archive', t => {
  const directory = mkdtempSync(join(tmpdir(), 'snapshot-age-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'mkosi.sources');
  const check = (today, ...dates) => {
    writeFileSync(file, dates.map(date => `Types: deb\nURIs: https://snapshot.example/archive/debian/${date}T000000Z\n`).join('\n'));
    return spawnSync(process.execPath, [fileURLToPath(new URL('./snapshot-age.mjs', import.meta.url)), file, today], { encoding: 'utf8' });
  };
  assert.equal(check('2026-03-31T12:00:00Z', '20260301', '20260301').status, 0);
  const old = check('2026-04-01T00:00:00Z', '20260320', '20260301');
  assert.equal(old.status, 1);
  assert.match(old.stderr, /31 days old/);
  assert.match(check('2026-04-01T00:00:00Z').stderr, /No snapshot dates/);
});
