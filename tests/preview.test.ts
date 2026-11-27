import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PreviewRegistry, extensionOf, normalizePath, resolveLink, slugify } from '../ui/src/preview.ts';

const provider = (name: string, extra: object) => ({ name, render: () => '', ...extra });

test('a preview provider is found by extension first, then by language', () => {
  const reg = new PreviewRegistry();
  const md = provider('Markdown', { languages: ['Markdown'], extensions: ['md'] });
  const csv = provider('CSV', { extensions: ['csv'] });
  reg.register(md);
  reg.register(csv);
  assert.equal(reg.find({ name: '/a/README.MD', language: 'Plain Text' }), md);
  assert.equal(reg.find({ name: 'Untitled-1', language: 'markdown' }), md);
  assert.equal(reg.find({ name: '/a/data.csv', language: 'Markdown' }), csv);
  assert.equal(reg.find({ name: '/a/main.js', language: 'JavaScript' }), undefined);
  assert.equal(reg.find({ name: '/a/.md', language: 'Plain Text' }), undefined);

  // A later registration replaces an earlier one until it is removed again.
  const other = provider('Other', { extensions: ['md'] });
  const dispose = reg.register(other);
  assert.equal(reg.find({ name: 'x.md', language: '' }), other);
  dispose();
  assert.equal(reg.find({ name: 'x.md', language: '' }), md);
});

test('file extensions come from the last path segment', () => {
  assert.equal(extensionOf('/a.b/readme'), '');
  assert.equal(extensionOf('C:\\docs\\Notes.Md'), 'md');
  assert.equal(extensionOf('a.tar.gz'), 'gz');
});

test('links in a preview resolve against the previewed file', () => {
  const at = '/work/demo/docs/guide.md';
  assert.deepEqual(resolveLink('#usage', at), { kind: 'anchor', id: 'usage' });
  assert.deepEqual(resolveLink('#caf%C3%A9', at), { kind: 'anchor', id: 'café' });
  assert.deepEqual(resolveLink('https://example.com/a?b#c', at), { kind: 'external', url: 'https://example.com/a?b#c' });
  assert.deepEqual(resolveLink('MAILTO:a@example.com', at), { kind: 'external', url: 'MAILTO:a@example.com' });
  assert.deepEqual(resolveLink('other.md', at), { kind: 'file', path: '/work/demo/docs/other.md', fragment: '' });
  assert.deepEqual(resolveLink('../img/my%20logo.png?raw=1#top', at), { kind: 'file', path: '/work/demo/img/my logo.png', fragment: 'top' });
  assert.deepEqual(resolveLink('./a/./b/../c.md', at), { kind: 'file', path: '/work/demo/docs/a/c.md', fragment: '' });
  assert.deepEqual(resolveLink('../../../../etc/hosts', at), { kind: 'file', path: '/etc/hosts', fragment: '' });
  assert.deepEqual(resolveLink('/abs/x.md', at), { kind: 'file', path: '/abs/x.md', fragment: '' });
  assert.deepEqual(resolveLink('file:///abs/x%20y.md', at), { kind: 'file', path: '/abs/x y.md', fragment: '' });
  assert.deepEqual(resolveLink('', at), { kind: 'none' });
});

test('links that could run something are ignored', () => {
  const at = '/work/demo/a.md';
  for (const href of ['javascript:alert(1)', 'JavaScript:alert(1)', ' javascript:alert(1)', 'data:text/html,<script>1</script>', 'vbscript:x', 'vscode://file/x', 'tauri://localhost/x']) {
    assert.deepEqual(resolveLink(href, at), { kind: 'none' }, href);
  }
  // Without a file there is nothing to resolve a relative link against.
  assert.deepEqual(resolveLink('other.md', null), { kind: 'none' });
  assert.deepEqual(resolveLink('#x', null), { kind: 'anchor', id: 'x' });
});

test('links resolve on Windows paths', () => {
  const at = 'C:\\docs\\guide.md';
  assert.deepEqual(resolveLink('img/a.png', at), { kind: 'file', path: 'C:\\docs\\img\\a.png', fragment: '' });
  assert.deepEqual(resolveLink('..\\x.md', at), { kind: 'file', path: 'C:\\x.md', fragment: '' });
  assert.deepEqual(resolveLink('D:\\other\\y.md', at), { kind: 'file', path: 'D:\\other\\y.md', fragment: '' });
  assert.deepEqual(resolveLink('file:///C:/docs/z.md', at), { kind: 'file', path: 'C:/docs/z.md', fragment: '' });
  assert.equal(normalizePath('C:\\a\\..\\..\\b'), 'C:\\b');
  assert.equal(normalizePath('/a//b/./c/..'), '/a/b');
});

test('heading anchors follow the GitHub convention', () => {
  assert.equal(slugify('Getting Started'), 'getting-started');
  assert.equal(slugify("What's new in v2.0?"), 'whats-new-in-v20');
  assert.equal(slugify('  Überblick & Ziele  '), 'überblick--ziele');
  assert.equal(slugify('snake_case-name'), 'snake_case-name');
});
