import { expect, test } from '@playwright/test';
import { FILES, editorText, mock, openFromTree, runCommand, start, tab } from './helpers';

const backups = (page: import('@playwright/test').Page) =>
  mock(page, (m) => Object.fromEntries(Object.entries(m.backups).map(([id, data]) => [id, JSON.parse(data as string)])));
const record = (r: object) => JSON.stringify({ v: 1, title: '', eol: '\n', language: 'Plain Text', mtime: 0, ...r });

test('unsaved text is backed up as it is typed and the backup goes when it is saved', async ({ page }) => {
  await start(page);
  await openFromTree(page, 'README.md');
  await page.keyboard.press('Control+End');
  await page.keyboard.type('draft');
  await expect.poll(async () => Object.values(await backups(page)).map((b: any) => [b.path, b.content])).toEqual([
    ['/work/demo/README.md', FILES['/work/demo/README.md'] + 'draft'],
  ]);
  // A file that never had a name is kept too.
  await page.keyboard.press('Control+N');
  await page.keyboard.type('scratch');
  await expect.poll(async () => Object.values(await backups(page)).map((b: any) => b.path)).toEqual(['/work/demo/README.md', null]);

  await tab(page, 'README.md').click();
  await page.keyboard.press('Control+S');
  await expect.poll(async () => Object.values(await backups(page)).map((b: any) => b.content)).toEqual(['scratch']);

  // Undoing back to the saved text, or closing without saving, needs no backup either.
  await tab(page, 'Untitled-1').click();
  await page.keyboard.press('Control+W');
  await page.locator('#palette-list .pick', { hasText: "Don't Save" }).click();
  await expect.poll(async () => Object.keys(await backups(page))).toEqual([]);
  await tab(page, 'README.md').click();
  await page.keyboard.type('x');
  await expect.poll(async () => Object.keys(await backups(page)).length).toBe(1);
  await page.keyboard.press('Control+Z');
  await expect.poll(async () => Object.keys(await backups(page))).toEqual([]);
});

test('after a crash the unsaved tabs come back unsaved', async ({ page }) => {
  const disk = FILES['/work/demo/README.md'];
  await start(page, {
    backups: [
      { id: 'r0', data: record({ path: '/work/demo/README.md', content: disk + 'unsaved edit\n', mtime: 1 }) },
      { id: 'r1', data: record({ path: null, title: 'Untitled-3', content: 'never saved', language: 'Markdown' }) },
      { id: 'r2', data: record({ path: '/work/demo/gone.txt', content: 'file was deleted' }) },
      { id: 'r3', data: record({ path: '/work/demo/src/util.js', content: FILES['/work/demo/src/util.js'] }) },
      { id: 'r4', data: 'not json' },
    ],
  });
  await expect(page.locator('.toast', { hasText: 'Restored unsaved changes in 4 tabs' })).toBeVisible();
  await expect(tab(page, 'README.md')).toHaveClass(/dirty/);
  await expect(tab(page, 'README.md')).toHaveClass(/active/);
  expect(await editorText(page)).toBe(disk + 'unsaved edit\n');
  // The file on disk is untouched, and undo leads back to it.
  expect(await mock(page, (m) => m.read('/work/demo/README.md'))).toBe(disk);
  await page.keyboard.press('Control+Z');
  expect(await editorText(page)).toBe(disk);
  await page.keyboard.press('Control+Shift+Z');

  await tab(page, 'Untitled-1').click();
  expect(await editorText(page)).toBe('never saved');
  await expect(tab(page, 'Untitled-1')).toHaveClass(/dirty/);
  await expect(page.locator('#status-right')).toContainText('Markdown');
  await tab(page, 'gone.txt').click();
  expect(await editorText(page)).toBe('file was deleted');
  await expect(tab(page, 'gone.txt')).toHaveClass(/dirty/);
  // A backup equal to the file is just the file: clean, and its backup is dropped.
  await expect(tab(page, 'util.js')).not.toHaveClass(/dirty/);
  await expect.poll(async () => Object.keys(await backups(page)).sort()).toEqual(['r0', 'r1', 'r2']);

  // The restored tabs keep being backed up under the ids they came with.
  await tab(page, 'gone.txt').click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type('!');
  await expect.poll(async () => ((await backups(page)) as any).r2.content).toBe('file was deleted!');
  await page.keyboard.press('Control+S');
  await expect.poll(async () => Object.keys(await backups(page)).sort()).toEqual(['r0', 'r1']);
  expect(await mock(page, (m) => m.read('/work/demo/gone.txt'))).toBe('file was deleted!');
});

test('a restored file that changed on disk meanwhile is flagged, and saving asks first', async ({ page }) => {
  await start(page, {
    backups: [{ id: 'r0', data: record({ path: '/work/demo/README.md', content: 'my unsaved version\n', mtime: 12345 }) }],
  });
  await expect(tab(page, 'README.md')).toHaveClass(/dirty/);
  await expect(page.locator('#status-left')).toContainText('Changed on disk');
  await page.keyboard.press('Control+S');
  await expect(page.locator('#palette-list')).toContainText('Overwrite');
  await page.keyboard.press('Escape');
  expect(await mock(page, (m) => m.read('/work/demo/README.md'))).toBe(FILES['/work/demo/README.md']);
});

test('with hot exit off nothing is backed up', async ({ page }) => {
  await start(page, { files: { ...FILES, '/config/settings.json': '{ "files.hotExit": false }' } });
  await openFromTree(page, 'README.md');
  await page.keyboard.type('x');
  await page.waitForTimeout(1500);
  expect(Object.keys(await backups(page))).toEqual([]);
});

test('reloading the window after choosing not to save does not bring the text back', async ({ page }) => {
  await start(page);
  await openFromTree(page, 'README.md');
  await page.keyboard.type('discard me');
  await expect.poll(async () => Object.keys(await backups(page)).length).toBe(1);
  await runCommand(page, 'Developer: Reload Window');
  await page.locator('#palette-list .pick', { hasText: /Without Saving/ }).click();
  await page.waitForFunction(() => (window as any).fedit !== undefined && (window as any).__mock && Object.keys((window as any).__mock.backups).length === 0);
  await expect(tab(page, 'README.md')).not.toHaveClass(/dirty/);
});

test('recovered text never replaces other unsaved text or a file it cannot go into', async ({ page }) => {
  await start(page, {
    files: { ...FILES, '/work/demo/bad.txt': 'lossy:caf�\n' },
    backups: [
      // Two windows had edited the same file differently.
      { id: 'r0', data: record({ path: '/work/demo/README.md', content: 'version one\n' }) },
      { id: 'r1', data: record({ path: '/work/demo/README.md', content: 'version two\n' }) },
      // The file was replaced by something that is not valid UTF-8, so it opens read-only.
      { id: 'r2', data: record({ path: '/work/demo/bad.txt', content: 'my text\n' }) },
    ],
  });
  await expect(page.locator('.toast', { hasText: 'Restored unsaved changes in 3 tabs' })).toBeVisible();
  await tab(page, 'README.md').click();
  expect(await editorText(page)).toBe('version one\n');
  await tab(page, 'README.md (recovered)').click();
  expect(await editorText(page)).toBe('version two\n');
  await tab(page, 'bad.txt (recovered)').click();
  expect(await editorText(page)).toBe('my text\n');
  await expect(tab(page, 'bad.txt (recovered)')).toHaveClass(/dirty/);
  // Every one of them is still backed up, each under its own id.
  await expect.poll(async () => Object.entries(await backups(page)).map(([id, b]: any) => [id, b.content]).sort()).toEqual([
    ['r0', 'version one\n'], ['r1', 'version two\n'], ['r2', 'my text\n'],
  ]);
});

test('a conflict known before the crash is still a conflict after it', async ({ page }) => {
  await start(page);
  await openFromTree(page, 'README.md');
  await page.keyboard.type('mine ');
  await mock(page, (m) => m.externalWrite('/work/demo/README.md', 'theirs\n'));
  await expect(page.locator('#status-left')).toContainText('Changed on disk');
  await expect.poll(async () => Object.values(await backups(page)).map((b: any) => b.conflict)).toEqual([true]);
  const saved = await mock(page, (m) => Object.entries(m.backups).map(([id, data]) => ({ id, data })));

  // The crash, and the next start with what was left behind.
  await page.evaluate(() => sessionStorage.clear());
  await start(page, { files: { ...FILES, '/work/demo/README.md': 'theirs\n' }, backups: saved as any });
  await expect(tab(page, 'README.md')).toHaveClass(/dirty/);
  await expect(page.locator('#status-left')).toContainText('Changed on disk');
});

test('a backup that could not be removed is tried again, and typing elsewhere does not hold it up', async ({ page }) => {
  await start(page);
  await openFromTree(page, 'README.md');
  await page.keyboard.type('x');
  await expect.poll(async () => Object.keys(await backups(page)).length).toBe(1);
  await page.evaluate(() => {
    const backend = (window as any).fedit.backend;
    const real = backend.backupDelete;
    let failed = false;
    backend.backupDelete = async (id: string) => {
      if (!failed) {
        failed = true;
        throw 'disk busy';
      }
      return real(id);
    };
  });
  await page.keyboard.press('Control+S');
  // Keep typing in another tab, faster than the quiet period, for a while.
  await openFromTree(page, 'src', 'main.js');
  const until = Date.now() + 9000;
  let gone = false;
  while (Date.now() < until && !gone) {
    await page.keyboard.type('y');
    await page.waitForTimeout(300);
    gone = !Object.values(await backups(page)).some((b: any) => b.path === '/work/demo/README.md');
  }
  expect(gone).toBe(true);
  await expect(page.locator('.toast', { hasText: 'Unsaved changes are not being backed up' })).toBeVisible();
});
