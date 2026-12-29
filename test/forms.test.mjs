import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import types from '../types.json' with {type: 'json'};
import {applyRequest, readRequest} from '../src/requests.mjs';

// GitHub uses the field labels as Markdown headings, in template order.
function template(action) {
  const path = new URL(`../.github/ISSUE_TEMPLATE/${action}-extension.yml`, import.meta.url);
  const blocks = readFileSync(path, 'utf8').split(/^ +- type: /m).slice(1);
  return blocks.filter(block => !block.startsWith('markdown')).map(block => ({
    id: block.match(/^ +id: (\S+)/m)[1],
    label: block.match(/^ +label: (.+)/m)[1],
    required: /^ +required: true$/m.test(block),
    options: [...block.matchAll(/^ +- (\S+)$/gm)].map(match => match[1]),
  }));
}

const answers = {
  entry: '42@3', platform: 'github', source: 'Owner/Example', name: 'Display name',
  types: 'plugin, resourcepack', author: 'Team', description: 'Project details',
};

function sections(fields, values = answers) {
  return fields.map(({id, label}) => `### ${label}\n\n${values[id] ?? '_No response_'}`);
}

function parse(parts) {
  return readRequest({body: parts.join('\n\n')}, types);
}

for (const action of ['add', 'edit']) {
  const fields = template(action);
  test(`${action} form requires a source and accepts optional types for both platforms`, () => {
    const required = fields.filter(field => field.required).map(field => field.id);
    const common = ['platform', 'source', 'name'];
    assert.deepEqual(required, action === 'edit' ? ['entry', ...common] : common);
    // Edit links prefill text inputs. GitHub does not reliably preselect dropdowns.
    assert.deepEqual(fields.find(field => field.id === 'platform').options, action === 'add' ? ['github', 'external'] : []);
    for (const [platform, source] of [['github', 'Owner/Example'], ['external', 'https://example.org/project']]) {
      const values = {...answers, platform, source};
      const parts = sections(fields, values);
      const request = parse(parts);
      assert.deepEqual(request.target, action === 'edit' ? {issue: 42, revision: 3} : undefined);
      assert.deepEqual(request.entry, {
        source: platform, url: platform === 'github' ? 'https://github.com/Owner/Example' : source,
        name: answers.name, types: ['plugin', 'resourcepack'], author: answers.author, description: answers.description,
      });
      assert.deepEqual(parse(parts.slice(0, -3)).entry, request.entry); // Legacy forms ended at Description.
      assert.deepEqual(parse(parts.slice(0, -1)).entry, request.entry); // Later forms ended at QQ.
      const invites = {discord: 'https://discord.gg/Example', qq: '12345678'};
      assert.deepEqual(parse(sections(fields, {...values, ...invites})).entry, {...request.entry, ...invites});
      const translations = {name: {en: 'Example'}, author: {'zh-Hans': '作者'}, description: {en: 'Details'}};
      const localized = parse(sections(fields, {...values, translations: JSON.stringify(translations, null, 2)}));
      assert.deepEqual(localized.entry, {...request.entry, translations});
      assert.throws(() => parse(sections(fields, {...values, source: null})), /source/i);
      assert.deepEqual(parse(sections(fields, {...values, types: null})).entry.types, []);
    }
  });

  test(`${action} form rejects incomplete and duplicate sections or line breaks in single-line inputs`, () => {
    const parts = sections(fields);
    assert.throws(() => parse(parts.slice(0, -2)), /field/i);
    assert.throws(() => parse([...parts, parts.at(-1)]), /section/i);
    assert.throws(() => parse(sections(fields, {...answers, name: 'One\nTwo'})), /field/i);
  });
}

test('invalid optional translations are excluded and explained before review', () => {
  const fields = template('add');
  for (const translations of [
    '{', '[]', '{"author":"Team"}', '{"author":{"fr":"Team"}}', '{"author":{"en":" "}}',
    '{"discord":"https://discord.gg/Test"}', '{"icon":"icon.png"}',
  ]) {
    const {entry, warnings} = parse(sections(fields, {...answers, translations}));
    assert.equal(entry.translations, undefined);
    assert.ok(Object.keys(warnings).some(key => key.startsWith('translations')));
  }
});

test('edits retain rejected fields, accept valid translations and distinguish explicit removal', () => {
  const fields = template('edit');
  const current = {
    ...parse(sections(fields)).entry, issue: 42, revision: 3, qq: '12345678', discord: 'https://discord.gg/Good',
    translations: {author: {en: 'Before', 'zh-Hans': '原作者'}},
  };
  const request = parse(sections(fields, {
    ...answers, discord: 'https://untrusted.example/redirect', qq: '', types: 'plugin, unsupported',
    translations: JSON.stringify({author: {en: 'After', 'zh-Hans': null}}),
  }));
  assert.match(request.warnings.discord, /discord\.gg/);
  assert.match(request.warnings['translations.author.zh-Hans'], /text/);
  assert.ok(request.warnings.types);
  const result = applyRequest([current], request, 50);
  assert.deepEqual(result.translations.author, {en: 'After', 'zh-Hans': '原作者'});
  assert.deepEqual(result.types, ['plugin']);
  assert.equal(result.discord, current.discord);
  assert.equal(result.qq, undefined);
});

test('mixed-language text is shortened only at whole graphemes, including the ellipsis in the limit', () => {
  const fields = template('add');
  const prefix = '纸'.repeat(58) + 'CE';
  const {entry, warnings} = parse(sections(fields, {
    ...answers, name: prefix + '👩‍💻XY', author: 'a'.repeat(100),
    translations: JSON.stringify({author: {en: 'a'.repeat(98) + 'e\u0301XY', 'zh-Hans': '林'.repeat(51)}}),
  }));
  assert.equal(entry.name, prefix + '…');
  assert.deepEqual(warnings.name, {from: 122, to: 119, limit: 120});
  assert.equal(entry.author, 'a'.repeat(100));
  assert.equal(entry.translations.author.en, 'a'.repeat(98) + 'e\u0301…');
  assert.equal(entry.translations.author['zh-Hans'], '林'.repeat(49) + '…');
});

test('legacy edits preserve manual translations and explicit edits can replace or clear them', () => {
  const fields = template('edit');
  const parts = sections(fields);
  const translations = {author: {'zh-Hans': '作者'}};
  const current = {...parse(parts).entry, issue: 42, revision: 3, translations, qq: '12345678'};
  const edit = body => applyRequest([current], parse(body), 45);
  const oldest = edit(parts.slice(0, -3));
  assert.deepEqual(oldest.translations, translations);
  assert.equal(oldest.qq, current.qq);
  const legacy = edit(parts.slice(0, -1));
  assert.deepEqual(legacy.translations, translations);
  assert.equal(legacy.qq, undefined);
  assert.equal(edit(parts).translations, undefined);
  assert.equal(edit(sections(fields, {...answers, translations: '{}'})).translations, undefined);
  const replacement = {name: {en: 'Example'}};
  assert.deepEqual(edit(sections(fields, {...answers, translations: JSON.stringify(replacement)})).translations, replacement);
});

test('edits require a valid issue and revision for an existing listing', () => {
  const fields = template('edit');
  for (const entry of [null, '42', '42@0', '0@3']) {
    assert.throws(() => parse(sections(fields, {...answers, entry})), /entry/i);
  }
  const edit = parse(sections(fields));
  assert.throws(() => applyRequest([], edit, 45), /entry changed/i);
});
