import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFilter, matchingPattern } from '../src/ignore.js';

test('ignore patterns', () => {
  const f = createFilter({ ignore: ['node_modules', '*.log', '/drafts', 'src/**/*.map'] });
  assert.equal(f('node_modules'), true);
  assert.equal(f('a/node_modules/x.js'), true);
  assert.equal(f('logs/app.log'), true);
  assert.equal(f('drafts/a.md'), true);
  assert.equal(f('x/drafts/a.md'), false);
  assert.equal(f('src/a/b.js.map'), true);
  assert.equal(f('index.php'), false);
});

test('include (whitelist) patterns', () => {
  const f = createFilter({ include: ['/public/', 'index.php', 'src/*/views'], ignore: ['*.log'] });
  assert.equal(f('public', true), false);
  assert.equal(f('public/css/site.css'), false);
  assert.equal(f('public/debug.log'), true, 'ignore still applies inside the whitelist');
  assert.equal(f('index.php'), false);
  assert.equal(f('lib/index.php'), false, 'a pattern without / matches anywhere');
  assert.equal(f('lib', true), false, 'folders that may hold a match are walked');
  assert.equal(f('lib/other.php'), true);
  assert.equal(f('README.md'), true);
  assert.equal(f('src', true), false);
  assert.equal(f('src/app', true), false);
  assert.equal(f('src/app', false), true, 'the folder itself is not synced');
  assert.equal(f('src/app/views/home.html'), false);
  assert.equal(f('src/app/models/user.js'), true);
  assert.equal(f('src/app/models', true), false, 'index.php could be anywhere, so every folder is walked');
  assert.equal(createFilter({ include: ['src/*/views'] })('src/app/models', true), true);
});

test('anchored whitelist does not walk unrelated folders', () => {
  const f = createFilter({ include: ['/public'] });
  assert.equal(f('vendor', true), true);
  assert.equal(f('public', true), false);
  assert.equal(f('a/public/x'), true);
});

test('matchingPattern', () => {
  assert.equal(matchingPattern(['/a', '*.log'], 'a/b/c'), '/a');
  assert.equal(matchingPattern(['/a', '*.log'], 'x/y.log'), '*.log');
  assert.equal(matchingPattern(['/a'], 'b'), null);
});
