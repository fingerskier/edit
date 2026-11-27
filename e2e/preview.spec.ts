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
  await expect(page.locator(`${preview} h2#user-content-the-end`)).toBeInViewport();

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

test('a document cannot borrow the app\'s ids and classes, or use an image map as a link', async ({ page }) => {
  const doc = [
    '# Palette',
    '',
    '<div id="palette" class="menu toast language-x">Fake dialog</div>',
    '<map name="jump"><area shape="rect" coords="0,0,200,200" href="https://example.com/escaped"></map>',
    '<img usemap="#jump" width="200" height="200" alt="mapped" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7">',
    '',
  ].join('\n');
  await start(page, { files: { ...FILES, '/work/demo/README.md': doc } });
  await openFromTree(page, 'README.md');
  await page.keyboard.press('Control+Shift+V');
  const fake = page.locator(`${preview} div`, { hasText: 'Fake dialog' });
  await expect(fake).toHaveAttribute('id', 'user-content-palette');
  await expect(fake).toHaveAttribute('class', 'language-x');
  expect(await fake.evaluate((el) => getComputedStyle(el).position)).toBe('static');
  await expect(page.locator(`${preview} h1`)).toHaveAttribute('id', 'user-content-palette');
  expect(await page.locator(`${preview} map, ${preview} area, ${preview} [usemap]`).count()).toBe(0);
  await page.locator(`${preview} img[alt="mapped"]`).click({ position: { x: 50, y: 50 } });
  await page.waitForTimeout(100);
  await expect(page).toHaveURL(/\/$/);
  expect(await mock(page, (m) => m.urls)).toEqual([]);
});

test('a link to a file that is not text is not handed to the system', async ({ page }) => {
  await start(page, { files: { ...FILES, '/work/demo/README.md': '[run me](data/logo.png)\n' } });
  await openFromTree(page, 'README.md');
  await page.keyboard.press('Control+Shift+V');
  await page.locator(`${preview} a`, { hasText: 'run me' }).click();
  await expect(page.locator('.toast', { hasText: 'logo.png is not a text file, so the link was not followed.' })).toBeVisible();
  expect(await mock(page, (m) => m.opened)).toEqual([]);
});

test('find brings the text back from a full preview, and the editor keeps its place', async ({ page }) => {
  const long = Array.from({ length: 400 }, (_, i) => `line ${i}`).join('\n\n');
  await start(page, { files: { ...FILES, '/work/demo/README.md': long } });
  await openFromTree(page, 'README.md');
  const scroller = page.locator('#editor .cm-scroller');
  await scroller.evaluate((el) => (el.scrollTop = 1500));
  await page.keyboard.press('Control+Shift+V');
  await expect(page.locator(`${preview} p`).first()).toHaveText('line 0');
  // Another tab and back: the hidden editor must not forget where it was.
  await openFromTree(page, 'src', 'main.js');
  await tab(page, 'README.md').click();
  await expect(page.locator('#editor')).toBeHidden();
  await page.keyboard.press('Control+F');
  await expect(page.locator('#editor .cm-search input[name=search]')).toBeFocused();
  await expect(page.locator('#preview')).toBeHidden();
  await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBe(1500);
});

test('losing the preview gives the keyboard back to the text', async ({ page }) => {
  await start(page, { files });
  // A provider that goes away while its preview is showing.
  await page.keyboard.press('Control+N');
  await page.keyboard.type('plain');
  await page.evaluate(() => {
    const wb = (window as any).fedit.workbench;
    (window as any).__dispose = wb.previews.register({ name: 'Plain', languages: ['Plain Text'], render: (t: string) => document.createTextNode('P:' + t) });
    wb.togglePreview('full');
  });
  await expect(page.locator(preview)).toHaveText('P:plain');
  await page.evaluate(() => {
    (window as any).__dispose();
    (window as any).fedit.workbench.refreshPreview();
  });
  await expect(page.locator('#preview')).toBeHidden();
  await expect(page.locator('#editor')).toBeVisible();
  await page.keyboard.type('!');
  expect(await editorText(page)).toBe('plain!');

  // Changing the language through the picker, away from one that previews.
  await openFromTree(page, 'README.md');
  await page.keyboard.press('Control+Shift+V');
  await expect(page.locator(`${preview} h1`)).toHaveText('Guide');
  await page.evaluate(() => {
    const wb = (window as any).fedit.workbench;
    wb.active.path = null; // an untitled buffer: only its language makes it Markdown
    wb.active.title = 'Untitled-9';
  });
  await runCommand(page, 'Change Language Mode');
  await page.locator('#palette-input').fill('Plain Text');
  await page.keyboard.press('Enter');
  await expect(page.locator('#editor')).toBeVisible();
  await page.keyboard.press('Control+Home');
  await page.keyboard.type('Z');
  expect((await editorText(page)).startsWith('Z# Guide')).toBe(true);
});
