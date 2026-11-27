// The pane a preview is drawn in: it shows what a provider rendered, loads
// local images, and decides what a click on a link does.

import type { App } from './app.ts';
import { ID_PREFIX, resolveLink, type PreviewContext, type PreviewProvider } from './preview.ts';
import { basename } from './paths.ts';
import { errorText, toast } from './ui.ts';

/** Everything a click can follow somewhere. */
const LINKS = 'a, area';

export class PreviewPane {
  private serial = 0;
  private path: string | null = null;
  /** Local images already read, so re-rendering while typing does not flicker. */
  private images = new Map<string, string>();

  constructor(private app: App, readonly el: HTMLElement) {
    el.addEventListener('click', (e) => this.onClick(e));
    // A middle click must not navigate the window away from the app either.
    el.addEventListener('auxclick', (e) => {
      if ((e.target as HTMLElement).closest?.(LINKS)) e.preventDefault();
    });
  }

  /** Forget cached images; they are read again on the next render. */
  refresh(): void {
    this.images.clear();
  }

  /** Render and show. `reset` starts at the top instead of keeping the scroll position. */
  async render(provider: PreviewProvider, source: string, ctx: PreviewContext, opts: { reset?: boolean } = {}): Promise<void> {
    const serial = ++this.serial;
    const body = document.createElement('div');
    body.className = 'preview-body';
    try {
      const result = await provider.render(source, ctx);
      if (typeof result === 'string') body.innerHTML = result;
      else body.append(result);
    } catch (e) {
      body.className = 'preview-body preview-error';
      body.textContent = `${provider.name} preview failed: ${errorText(e)}`;
    }
    // A newer render started while this one was working: its result wins.
    if (serial !== this.serial) return;
    this.path = ctx.path;
    this.prepare(body);
    const top = this.el.scrollTop;
    this.el.replaceChildren(body);
    this.el.scrollTop = opts.reset ? 0 : top;
  }

  clear(): void {
    this.serial++;
    this.el.replaceChildren();
  }

  private prepare(body: HTMLElement): void {
    for (const a of body.querySelectorAll<HTMLAnchorElement>('a[href]')) {
      if (!a.title) a.title = a.getAttribute('href') ?? '';
    }
    for (const img of body.querySelectorAll<HTMLImageElement>('img[src]')) {
      const src = img.getAttribute('src') ?? '';
      if (/^(https?:|data:image\/)/i.test(src)) continue;
      const target = resolveLink(src, this.path);
      img.removeAttribute('src');
      if (target.kind !== 'file') continue;
      const cached = this.images.get(target.path);
      if (cached !== undefined) {
        img.src = cached;
        continue;
      }
      void this.app.backend.readDataUrl(target.path).then(
        (url) => {
          this.images.set(target.path, url);
          img.src = url;
        },
        () => {
          img.alt = img.alt || src;
          img.title = `Cannot load ${target.path}`;
        },
      );
    }
  }

  private onClick(e: MouseEvent): void {
    const a = (e.target as HTMLElement).closest?.(LINKS);
    if (!a || !this.el.contains(a)) return;
    // Never let the webview itself follow a link: it would replace the app.
    e.preventDefault();
    const target = resolveLink(a.getAttribute('href') ?? '', this.path);
    if (target.kind === 'anchor') this.scrollTo(target.id);
    else if (target.kind === 'external') this.app.backend.openUrl(target.url).catch((err) => toast(errorText(err), 'error'));
    else if (target.kind === 'file') void this.openFile(target.path);
  }

  private scrollTo(id: string): void {
    const find = (name: string) => this.el.querySelector(`#${CSS.escape(name)}, a[name="${CSS.escape(name)}"]`);
    (find(ID_PREFIX + id) ?? find(id))?.scrollIntoView({ block: 'start' });
  }

  private async openFile(path: string): Promise<void> {
    try {
      const stat = await this.app.backend.stat(path);
      // A link may only open text in the editor. It must never hand a file to
      // the system to open: that would let a document start a program.
      if (stat.kind === 'file') {
        const tab = await this.app.workbench.openFile(path, { external: false });
        if (!tab) toast(`${basename(path)} is not a text file, so the link was not followed.`, 'warn');
      } else if (stat.kind === 'dir') await this.app.backend.reveal(path);
      else toast(`${path} does not exist`, 'warn');
    } catch (e) {
      toast(errorText(e), 'error');
    }
  }
}
