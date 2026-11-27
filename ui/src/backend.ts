// The boundary between the web UI and the host. The Tauri implementation
// calls the Rust commands; `mock.ts` implements the same interface in memory
// for the browser (development and end-to-end tests).

export interface AppInfo {
  configDir: string;
  version: string;
  platform: string;
  sep: string;
  home: string;
  /** Paths this window was asked to open: the command line, or a new window's files. */
  paths: string[];
  /** Whether this window reopens the previous session. Only the app's first window does. */
  restore: boolean;
}

export interface FileData {
  kind: 'text' | 'binary' | 'large';
  content?: string | null;
  lossy: boolean;
  mtime: number;
  size: number;
}

export interface DirEntry {
  name: string;
  path: string;
  isDir: boolean;
}

export interface Stat {
  kind: 'file' | 'dir' | 'none';
  mtime: number;
  size: number;
}

export interface PluginSource {
  name: string;
  path: string;
  source?: string | null;
  error?: string | null;
}

import type { RecentOp, Recents } from './recents.ts';

export type BackendEvent = 'fs-changed' | 'open-paths' | 'close-requested';

export interface Backend {
  info(): Promise<AppInfo>;
  readFile(path: string): Promise<FileData>;
  /** Returns the new modification time. */
  writeFile(path: string, content: string): Promise<number>;
  /**
   * Update the state file every window shares, as one step in the host: apply
   * `recents`, then replace the top-level keys in `patch`. Resolves the state
   * as written, which includes what other windows saved.
   */
  updateState(patch: Record<string, unknown>, recents: RecentOp[]): Promise<Recents>;
  readDir(path: string): Promise<DirEntry[]>;
  listFiles(root: string, limit: number): Promise<string[]>;
  stat(path: string): Promise<Stat>;
  createFile(path: string): Promise<void>;
  createDir(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  trash(path: string): Promise<void>;
  openExternal(path: string): Promise<void>;
  /** Open a web or mail address in the system's default app. */
  openUrl(url: string): Promise<void>;
  /** An image file as a `data:` URL, for showing it in a preview. */
  readDataUrl(path: string): Promise<string>;
  reveal(path: string): Promise<void>;
  readPlugins(load: string[]): Promise<PluginSource[]>;
  watch(paths: string[]): Promise<void>;
  pickFiles(dir?: string): Promise<string[]>;
  pickFolder(dir?: string): Promise<string | null>;
  pickSave(dir?: string, name?: string): Promise<string | null>;
  /** Keep a copy of an unsaved tab against a crash; `data` is a BackupRecord as JSON. */
  backupWrite(id: string, data: string): Promise<void>;
  backupDelete(id: string): Promise<void>;
  /**
   * Called once as the window starts: resolves the backups to reopen, now
   * owned by this window under the ids given. They are what a run that ended
   * unexpectedly left behind, and this window's own if its page went away
   * without the user being asked.
   */
  backupAdopt(): Promise<{ id: string; data: string }[]>;
  /** Drop this window's backups: the user gave up its unsaved changes without closing it. */
  backupClear(): Promise<void>;
  setTitle(title: string): void;
  clipboardRead(): Promise<string>;
  clipboardWrite(text: string): Promise<void>;
  /**
   * Tell the host the UI is listening: it now handles window-close requests
   * itself. Resolves any paths the OS asked to open while the UI was starting.
   */
  ready(): Promise<string[]>;
  /** Open another editor window on these paths (none: an empty window). */
  newWindow(paths: string[]): Promise<void>;
  /** Close this window now. The last window to close ends the app. */
  closeWindow(): void;
  /** Ask every window to close; each raises `close-requested` and decides for itself. */
  quit(): void;
  on(event: BackendEvent, handler: (payload: any) => void): void;
  /** Files dropped onto the window. */
  onDrop(handler: (paths: string[]) => void): void;
}

async function createTauriBackend(): Promise<Backend> {
  const { invoke } = await import('@tauri-apps/api/core');
  const { getCurrentWebviewWindow } = await import('@tauri-apps/api/webviewWindow');
  // Listen on this window only: a plain `listen` also hears other windows' events.
  const self = getCurrentWebviewWindow();
  const { getCurrentWebview } = await import('@tauri-apps/api/webview');
  return {
    info: () => invoke('app_info'),
    readFile: (path) => invoke('read_file', { path }),
    writeFile: (path, content) => invoke('write_file', { path, content }),
    updateState: (patch, recents) => invoke('update_state', { patch, recents }),
    readDir: (path) => invoke('read_dir', { path }),
    listFiles: (root, limit) => invoke('list_files', { root, limit }),
    stat: (path) => invoke('stat', { path }),
    createFile: (path) => invoke('create_file', { path }),
    createDir: (path) => invoke('create_dir', { path }),
    rename: (from, to) => invoke('rename_path', { from, to }),
    trash: (path) => invoke('trash_path', { path }),
    openExternal: (path) => invoke('open_external', { path }),
    openUrl: (url) => invoke('open_url', { url }),
    readDataUrl: (path) => invoke('read_data_url', { path }),
    reveal: (path) => invoke('reveal_path', { path }),
    readPlugins: (load) => invoke('read_plugins', { load }),
    watch: (paths) => invoke('watch_paths', { paths }),
    pickFiles: (dir) => invoke('pick_files', { dir }),
    pickFolder: (dir) => invoke('pick_folder', { dir }),
    pickSave: (dir, name) => invoke('pick_save', { dir, name }),
    backupWrite: (id, data) => invoke('backup_write', { id, data }),
    backupDelete: (id) => invoke('backup_delete', { id }),
    backupAdopt: () => invoke('backup_adopt'),
    backupClear: () => invoke('backup_clear'),
    setTitle: (title) => void invoke('set_title', { title }),
    clipboardRead: () => invoke('clipboard_read'),
    clipboardWrite: (text) => invoke('clipboard_write', { text }),
    ready: () => invoke('frontend_ready'),
    newWindow: (paths) => invoke('new_window', { paths }),
    closeWindow: () => void invoke('close_window'),
    quit: () => void invoke('quit'),
    on: (event, handler) => void self.listen(event, (e) => handler(e.payload)),
    onDrop: (handler) =>
      void getCurrentWebview().onDragDropEvent((e) => {
        if (e.payload.type === 'drop') handler(e.payload.paths);
      }),
  };
}

export async function createBackend(): Promise<Backend> {
  if ('__TAURI_INTERNALS__' in window) return createTauriBackend();
  return (await import('./mock.ts')).createMockBackend();
}
