// Crash recovery. While a tab has unsaved changes its text is kept in a
// backup file by the host; when the app starts after ending unexpectedly,
// what it left behind is reopened as unsaved tabs.

import type { Text } from '@codemirror/state';
import type { App } from './app.ts';
import type { Tab } from './workbench.ts';
import { errorText, toast } from './ui.ts';

/** What is stored for one unsaved tab. */
export interface BackupRecord {
  v: 1;
  /** Absolute path, or null for a buffer that was never saved. */
  path: string | null;
  title: string;
  /** The text with `\n` line ends; `eol` says what the file uses. */
  content: string;
  eol: '\n' | '\r\n';
  language: string;
  /** Modification time of the file the edits were made on, 0 if none. */
  mtime: number;
  /** The file was already known to have changed on disk under these edits. */
  conflict: boolean;
}

export function parseBackup(data: string): BackupRecord | null {
  try {
    const r = JSON.parse(data);
    if (!r || r.v !== 1 || typeof r.content !== 'string') return null;
    return {
      v: 1,
      path: typeof r.path === 'string' && r.path ? r.path : null,
      title: typeof r.title === 'string' ? r.title : '',
      content: r.content.replace(/\r\n?/g, '\n'),
      eol: r.eol === '\r\n' ? '\r\n' : '\n',
      language: typeof r.language === 'string' ? r.language : 'Plain Text',
      mtime: typeof r.mtime === 'number' ? r.mtime : 0,
      conflict: r.conflict === true,
    };
  } catch {
    return null;
  }
}

/** Backups follow a change after this long without another one… */
const DELAY = 1000;
/** …and no later than this, however long the typing goes on. */
const MAX_WAIT = 3000;

export class Backups {
  /** What has been written for each tab: the document, and the rest of the record as a key. */
  private written = new Map<Tab, { doc: Text | null; meta: string }>();
  private timer: number | undefined;
  /** When the oldest change not yet synced was made; 0 if there is none. */
  private pendingSince = 0;
  private stopped = false;
  private queue: Promise<void> = Promise.resolve();
  private warned = false;

  constructor(private app: App) {}

  private idOf(tab: Tab): string {
    return tab.backupId ?? `t${tab.id}`;
  }

  /** Bring the backups in line with the tabs soon. Cheap to call often. */
  schedule(): void {
    if (this.stopped) return;
    const now = Date.now();
    this.pendingSince ||= now;
    clearTimeout(this.timer);
    // Typing in one tab must not hold up the others for ever: a backup that
    // is no longer wanted has to go, and a long burst still gets saved.
    const wait = Math.max(0, Math.min(DELAY, this.pendingSince + MAX_WAIT - now));
    this.timer = window.setTimeout(() => void this.sync(), wait);
  }

  /** Stop for good and wait for what is under way: the window is about to go. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.queue;
  }

  /** Write a backup for every tab with unsaved changes; remove those no longer needed. */
  sync(): Promise<void> {
    clearTimeout(this.timer);
    this.pendingSince = 0;
    if (this.stopped) return this.queue;
    this.queue = this.queue.then(() => this.run()).catch((e) => this.fail(e));
    return this.queue;
  }

  private fail(e: unknown): void {
    // One notice is enough: every keystroke would repeat it.
    if (!this.warned) {
      console.error('[fedit] cannot back up unsaved changes', e);
      toast(`Unsaved changes are not being backed up, so a crash would lose them: ${errorText(e)}`, 'warn');
    }
    this.warned = true;
  }

  /** Remove a tab's backup. It stays on the books until that has worked, to be tried again. */
  private async drop(tab: Tab): Promise<void> {
    try {
      await this.app.backend.backupDelete(this.idOf(tab));
      this.written.delete(tab);
    } catch (e) {
      this.fail(e);
    }
  }

  private async run(): Promise<void> {
    const { workbench: wb, backend, settings } = this.app;
    const enabled = settings['files.hotExit'];
    for (const tab of [...this.written.keys()]) {
      if (!wb.tabs.includes(tab)) await this.drop(tab);
    }
    for (const tab of wb.tabs) {
      const had = this.written.get(tab);
      if (!enabled || tab.readOnly || !wb.isDirty(tab)) {
        if (had) await this.drop(tab);
        continue;
      }
      const doc = wb.docOf(tab);
      const meta = JSON.stringify([tab.path, tab.title, tab.eol, tab.language, tab.mtime, tab.conflict]);
      if (had && had.doc === doc && had.meta === meta) continue;
      const record: BackupRecord = {
        v: 1, path: tab.path, title: tab.title, content: doc.toString(), eol: tab.eol, language: tab.language, mtime: tab.mtime, conflict: tab.conflict,
      };
      try {
        await backend.backupWrite(this.idOf(tab), JSON.stringify(record));
        this.written.set(tab, { doc, meta });
        this.warned = false;
      } catch (e) {
        this.fail(e);
      }
    }
  }

  /**
   * At startup: reopen what a run that ended unexpectedly left unsaved. Also
   * tells the host that this window's earlier backups no longer count.
   */
  async restore(): Promise<void> {
    let adopted: { id: string; data: string }[];
    try {
      adopted = await this.app.backend.backupAdopt();
    } catch (e) {
      this.fail(e);
      return;
    }
    const { workbench: wb } = this.app;
    let first: Tab | null = null;
    let count = 0;
    for (const { id, data } of adopted) {
      const record = parseBackup(data);
      if (!record) {
        // Not something this app wrote: there is no text in it to bring back.
        await this.app.backend.backupDelete(id).catch(() => undefined);
        continue;
      }
      let tab: Tab;
      try {
        tab = await wb.restoreUnsaved(record, id);
      } catch (e) {
        // The backup is left where it is, to be tried again at the next start.
        console.error('[fedit] cannot restore a backup', e);
        toast(`Could not restore unsaved changes to ${record.path ?? record.title}: ${errorText(e)}`, 'error');
        continue;
      }
      // Recorded as written with nothing known about it, so the next sync
      // rewrites it, or removes it if the text turned out to match the file.
      this.written.set(tab, { doc: null, meta: '' });
      first ??= tab;
      count++;
    }
    if (first) {
      wb.activate(first);
      toast(`Fedit did not close normally last time. Restored unsaved changes in ${count} ${count === 1 ? 'tab' : 'tabs'}.`, 'warn');
    }
    this.schedule();
  }
}
