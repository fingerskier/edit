// Rendered previews of a file ("Markdown → formatted page"). A provider turns
// the source text of one kind of file into HTML; this file holds the registry
// of providers and the DOM-free logic (which provider, where a link goes).

import type { Disposer } from './events.ts';
import { dirname, sepOf } from './paths.ts';

export interface PreviewContext {
  /** Absolute path of the file, or null for an untitled buffer. */
  path: string | null;
  /** The tab's language mode, e.g. "Markdown". */
  language: string;
  /** Highlight `code` as `language`, resolving the HTML, or null when the language is unknown. */
  highlight(code: string, language: string): Promise<string | null>;
}

export interface PreviewProvider {
  name: string;
  /** Language mode names this renders, compared without case. */
  languages?: string[];
  /** File extensions this renders, without the dot. */
  extensions?: string[];
  /**
   * Produce the page. A string is inserted as HTML as-is, so a provider is
   * responsible for making untrusted input safe.
   */
  render(source: string, ctx: PreviewContext): string | Node | Promise<string | Node>;
}

export type PreviewMode = 'off' | 'full' | 'side';

/** Prefix of every id inside the Markdown preview; `#usage` scrolls to `user-content-usage`. */
export const ID_PREFIX = 'user-content-';

export function extensionOf(name: string): string {
  const base = name.slice(Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\')) + 1);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

export class PreviewRegistry {
  private providers: PreviewProvider[] = [];

  /** Later registrations win, so a plugin can replace a built-in preview. */
  register(provider: PreviewProvider): Disposer {
    this.providers.unshift(provider);
    return () => {
      const i = this.providers.indexOf(provider);
      if (i >= 0) this.providers.splice(i, 1);
    };
  }

  /** The provider for a file: its extension decides first, then its language mode. */
  find(file: { name: string; language: string }): PreviewProvider | undefined {
    const ext = extensionOf(file.name);
    const language = file.language.toLowerCase();
    return (
      (ext ? this.providers.find((p) => p.extensions?.some((e) => e.toLowerCase() === ext)) : undefined) ??
      this.providers.find((p) => p.languages?.some((l) => l.toLowerCase() === language))
    );
  }
}

export type LinkTarget =
  | { kind: 'anchor'; id: string }
  | { kind: 'external'; url: string }
  | { kind: 'file'; path: string; fragment: string }
  | { kind: 'none' };

const decode = (text: string): string => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};

/** Resolve `.` and `..` in an absolute path, keeping its separator and root. */
export function normalizePath(path: string, sep = sepOf(path)): string {
  const unc = /^[\\/]{2}/.test(path);
  const parts = path.split(/[\\/]/);
  const root = unc ? sep : parts[0]; // '' for POSIX, 'C:' for Windows
  const out: string[] = [];
  for (const part of parts.slice(1)) {
    if (part === '' || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return root + sep + out.join(sep);
}

const isAbsolute = (path: string) => path.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(path) || path.startsWith('\\\\');

/**
 * Where a link or image address in a preview of `filePath` leads. Only web and
 * mail addresses leave the app; any other scheme is ignored.
 */
export function resolveLink(href: string, filePath: string | null): LinkTarget {
  const raw = href.trim();
  if (raw === '') return { kind: 'none' };
  if (raw.startsWith('#')) return { kind: 'anchor', id: decode(raw.slice(1)) };
  if (/^(https?:\/\/|mailto:)/i.test(raw)) return { kind: 'external', url: raw };
  let target = raw;
  if (/^file:\/\//i.test(raw)) {
    target = raw.replace(/^file:\/\/(localhost)?/i, '');
    if (/^\/[a-zA-Z]:/.test(target)) target = target.slice(1);
  } else if (/^[a-zA-Z][a-zA-Z0-9+.-]+:/.test(raw)) {
    // Another scheme (javascript:, data:, vscode:…). One letter is a drive: `C:\`.
    return { kind: 'none' };
  }
  const hash = target.indexOf('#');
  const fragment = hash >= 0 ? decode(target.slice(hash + 1)) : '';
  if (hash >= 0) target = target.slice(0, hash);
  const query = target.indexOf('?');
  if (query >= 0) target = target.slice(0, query);
  target = decode(target);
  if (target === '') return fragment ? { kind: 'anchor', id: fragment } : { kind: 'none' };
  if (isAbsolute(target)) return { kind: 'file', path: normalizePath(target), fragment };
  if (!filePath) return { kind: 'none' };
  const dir = dirname(filePath);
  return { kind: 'file', path: normalizePath(dir + '/' + target, sepOf(filePath)), fragment };
}

/** GitHub-style heading anchor: lower case, spaces to dashes, punctuation dropped. */
export function slugify(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');
}
