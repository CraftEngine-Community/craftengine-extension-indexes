import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import types from '../types.json' with {type: 'json'};
import {applyRequest, readRequest} from '../src/requests.mjs';

function request(action, values) {
  const path = new URL(`../.github/ISSUE_TEMPLATE/${action}-extension.yml`, import.meta.url);
  const labels = readFileSync(path, 'utf8').matchAll(/^ +label: (.+)/gm);
  const body = Array.from(labels, ([, key]) => `### ${key}\n\n${values[key] ?? '_No response_'}`).join('\n\n');
  return readRequest({body}, types);
}

test('public submissions accept external pages and direct GitHub users to Topics', () => {
  const add = Source => request('add', {Source, Name: 'Example'});
  assert.equal(add('https://example.org/project').entry.source, 'external');
  assert.throws(() => add('https://github.com/Owner/Example'), /craftengine-extension/);
  assert.throws(() => add('Owner/Example'), /craftengine-extension/);
});

test('edits cannot replace the listed repository or switch platforms', () => {
  const edit = Source => request('edit', {Entry: '42@3', Platform: 'github', Source, Name: 'Example'});
  const current = {...edit('Owner/Example').entry, issue: 42, revision: 3};
  assert.throws(() => applyRequest([current], edit('Owner/Other'), 50), /repository URL/);
  assert.throws(() => applyRequest([{...current, source: 'external', url: 'https://example.org'}], edit('Owner/Example'), 50), /platform/);
});

test('an invalid edit keeps the approved field while explicit blanks clear it', () => {
  const change = request('edit', {
    Entry: '42@3', Platform: 'external', Source: 'https://example.org', Name: 'Example',
    Discord: 'https://untrusted.example/redirect', Types: 'plugin, unsupported',
    Translations: JSON.stringify({author: {en: 'After', 'zh-Hans': null}}),
  });
  const current = {
    ...change.entry, issue: 42, revision: 3, qq: '12345678', discord: 'https://discord.gg/Good',
    translations: {author: {en: 'Before', 'zh-Hans': '原作者'}},
  };
  const result = applyRequest([current], change, 50);
  assert.match(change.warnings.discord, /discord\.gg/);
  assert.deepEqual(result.translations.author, {en: 'After', 'zh-Hans': '原作者'});
  assert.deepEqual(result.types, ['plugin']);
  assert.equal(result.discord, current.discord);
  assert.equal(result.qq, undefined);
});

test('mixed-language text truncates at a grapheme boundary', () => {
  const prefix = '纸'.repeat(58) + 'CE';
  const {entry} = request('add', {Source: 'https://example.org', Name: prefix + '👩‍💻XY'});
  assert.equal(entry.name, prefix + '…');
});
