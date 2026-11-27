import { expect, test } from '@playwright/test';
import { FILES, editorText, mock, openFromTree, runCommand, start, tab } from './helpers';

const DOC = [
  '# Guide',
  '',
  'Some *emphasis* and a [site](https://example.com/x), a [file](src/main.js), a [jump](#the-end).',
  '',
  '- [ ] todo',
  '- [x] done',
  '',
  '| a | b |',
  '| - | - |',
  '| 1 | 2 |',
  '',
  '```js',
  'const answer = 42;',
  '```',
  '',
  '![logo](data/logo.png)',
  '',
  '<script>window.__pwned = 1</script>',
  '<img src="x" onerror="window.__pwned = 2">',
  '<a href="javascript:window.__pwned = 3">bad</a>',
  '<div style="position:fixed;inset:0">cover</div>',
  '',
  '## The End',
  '',
].join('\n');

const files = { ...FILES, '/work/demo/README.md': DOC };
const preview = '#preview .preview-body';

test('markdown renders as a page, replacing the editor and back again', async ({ page }) => {
  await start(page, { files });
  await openFromTree(page, 'README.md');
  await expect(page.locator('#preview')).toBeHidden();
  await expect(page.locator('#status-right')).toContainText('Preview');

  await page.keyboard.press('Control+Shift+V');
  await expect(page.locator(`${preview} h1`)).toHaveText('Guide');
  await expect(page.locator('#editor')).toBeHidden();
  await expect(page.locator(`${preview} em`)).toHaveText('emphasis');
  await expect(page.locator(`${preview} table td`)).toHaveText(['1', '2']);
  await expect(page.locator(`${preview} li.task input`)).toHaveCount(2);
  expect(await page.locator(`${preview} li.task input`).evaluateAll((els) => els.map((e) => (e as HTMLInputElement).checked))).toEqual([false, true]);
  // Code blocks are highlighted, and a local image is read through the host.
  await expect(page.locator(`${preview} pre code .tok-keyword`)).toHaveText('const');
  await expect.poll(() => mock(page, (m) => m.images)).toEqual(['/work/demo/data/logo.png']);
  await expect(page.locator(`${preview} img[alt="logo"]`)).toHaveAttribute('src', /^data:image\//);

  await page.keyboard.press('Control+Shift+V');
  await expect(page.locator('#preview')).toBeHidden();
  await expect(page.locator('#editor')).toBeVisible();
  // The editor has the keyboard again.
  await page.keyboard.press('Control+Home');
  await page.keyboard.type('x');
  expect((await editorText(page)).startsWith('x# Guide')).toBe(true);
});

test('markup in a previewed file cannot run script or cover the window', async ({ page }) => {
  await start(page, { files });
  await openFromTree(page, 'README.md');
  await runCommand(page, 'View: Toggle Preview');
  await expect(page.locator(`${preview} h2`)).toHaveText('The End');
  await page.locator(`${preview} a`, { hasText: 'bad' }).click();
  await page.waitForTimeout(100);
  expect(await page.evaluate(() => (window as any).__pwned)).toBeUndefined();
  expect(await page.locator(`${preview} script, ${preview} [onerror], ${preview} [style]`).count()).toBe(0);
  expect(await page.locator(`${preview} a`, { hasText: 'bad' }).getAttribute('href')).toBeNull();
  await expect(page).toHaveURL(/\/$/);
});

test('the side preview follows the text as it is typed', async ({ page }) => {
  await start(page, { files });
  await openFromTree(page, 'README.md');
  await page.keyboard.press('Control+K');
  await page.keyboard.press('V');
  await expect(page.locator('#editor')).toBeVisible();
  await expect(page.locator(`${preview} h1`)).toHaveText('Guide');
  await page.keyboard.press('Control+Home');
  await page.keyboard.press('End');
  await page.keyboard.type(' Two');
  await expect(page.locator(`${preview} h1`)).toHaveText('Guide Two');
  // Unsaved text is what is shown; the file on disk is untouched.
  expect(await mock(page, (m) => m.read('/work/demo/README.md'))).toBe(DOC);

  // Each tab keeps its own mode; a file with no preview shows only its text.
  await openFromTree(page, 'src', 'main.js');
  await expect(page.locator('#preview')).toBeHidden();
  await expect(page.locator('#status-right')).not.toContainText('Preview');
  await page.keyboard.press('Control+Shift+V');
  await expect(page.locator('.toast', { hasText: 'No preview is available for JavaScript files.' })).toBeVisible();
  await tab(page, 'README.md').click();
  await expect(page.locator(`${preview} h1`)).toHaveText('Guide Two');
  await page.keyboard.press('Control+K');
  await page.keyboard.press('V');
  await expect(page.locator('#preview')).toBeHidden();
});

test('links in a preview open the browser, a file, or scroll', async ({ page }) => {
  await start(page, { files });
  await openFromTree(page, 'README.md');
  await page.keyboard.press('Control+Shift+V');
  await page.locator(`${preview} a`, { hasText: 'site' }).click();
  await expect.poll(() => mock(page, (m) => m.urls)).toEqual(['https://example.com/x']);
  await expect(page).toHaveURL(/\/$/);

  await page.locator(`${preview} a`, { hasText: 'jump' }).click();
  await expect(page.locator(`${preview} h2#the-end`)).toBeInViewport();

  await page.locator(`${preview} a`, { hasText: 'file' }).click();
  await expect(tab(page, 'main.js')).toHaveClass(/active/);
  expect(await editorText(page)).toBe(FILES['/work/demo/src/main.js']);
});

test('a new buffer previews once its language is Markdown', async ({ page }) => {
  await start(page, { files });
  await page.keyboard.press('Control+N');
  await page.keyboard.type('# Draft');
  await page.keyboard.press('Control+Shift+V');
  await expect(page.locator('.toast', { hasText: 'No preview is available' })).toBeVisible();
  await page.evaluate(() => {
    const wb = (window as any).fedit.workbench;
    return wb.setLanguage(wb.active, 'Markdown');
  });
  await page.keyboard.press('Control+Shift+V');
  await expect(page.locator(`${preview} h1`)).toHaveText('Draft');
});

test('a plugin can add a preview for another kind of file', async ({ page }) => {
  const source = `export default { activate(ctx) {
    ctx.previews.register({
      name: 'CSV',
      extensions: ['csv'],
      render(text, info) {
        const table = document.createElement('table');
        table.dataset.path = info.path;
        for (const line of text.trim().split('\\n')) {
          const row = table.insertRow();
          for (const cell of line.split(',')) row.insertCell().textContent = cell;
        }
        return table;
      },
    });
  } };`;
  await start(page, {
    files: { ...files, '/work/demo/data/t.csv': 'a,b\n1,<b>2</b>\n' },
    plugins: [{ name: 'csv', path: '/config/plugins/csv.js', source }],
  });
  await openFromTree(page, 'data', 't.csv');
  await page.keyboard.press('Control+Shift+V');
  await expect(page.locator(`${preview} table[data-path="/work/demo/data/t.csv"] td`)).toHaveText(['a', 'b', '1', '<b>2</b>']);
});
