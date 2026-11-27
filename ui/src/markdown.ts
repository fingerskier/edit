// The built-in Markdown preview. Loaded on first use, so the parser and the
// sanitizer cost nothing until a preview is opened.

import MarkdownIt from 'markdown-it';
import DOMPurify from 'dompurify';
import { ID_PREFIX, slugify, type PreviewContext, type PreviewProvider } from './preview.ts';

const md = new MarkdownIt({ html: true, linkify: true });

const purify = DOMPurify();
// The app's own class names must not be usable from a document either. Only
// the class naming a code block's language is kept.
purify.addHook('uponSanitizeAttribute', (_node, data) => {
  if (data.attrName !== 'class') return;
  data.attrValue = data.attrValue.split(/\s+/).filter((c) => /^language-[\w+#.-]+$/.test(c)).join(' ');
  if (!data.attrValue) data.keepAttr = false;
});

/**
 * Markdown may carry raw HTML, and the page it lands in can reach the whole
 * file system, so everything is sanitized: no scripts, no event handlers, no
 * forms, and no styling that could draw over the rest of the window.
 */
function sanitize(html: string): DocumentFragment {
  return purify.sanitize(html, {
    RETURN_DOM_FRAGMENT: true,
    USE_PROFILES: { html: true },
    // Image maps are links that are not `<a>`; nothing here needs them.
    FORBID_TAGS: ['style', 'form', 'input', 'button', 'textarea', 'select', 'option', 'dialog', 'nav', 'map', 'area'],
    FORBID_ATTR: ['style', 'srcset', 'usemap', 'ismap', 'action', 'formaction', 'autofocus', 'contenteditable', 'tabindex'],
    ALLOW_DATA_ATTR: false,
    // `id` and `name` get the ID_PREFIX, so a document cannot take the id of
    // a part of the app (and with it that part's styling and position).
    SANITIZE_NAMED_PROPS: true,
  });
}

/** `- [ ] todo` and `- [x] done` become checkboxes. */
function taskLists(root: DocumentFragment): void {
  for (const li of root.querySelectorAll('li')) {
    const host = li.firstElementChild?.tagName === 'P' && !li.firstChild?.textContent?.trim() ? li.firstElementChild : li;
    const first = host.firstChild?.nodeType === Node.TEXT_NODE ? (host.firstChild as Text) : null;
    const match = first && /^\s*\[([ xX])\]\s+/.exec(first.data);
    if (!first || !match) continue;
    first.data = first.data.slice(match[0].length);
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.disabled = true;
    box.checked = match[1] !== ' ';
    host.insertBefore(box, first);
    li.classList.add('task');
  }
}

function headingIds(root: DocumentFragment): void {
  const seen = new Map<string, number>();
  for (const heading of root.querySelectorAll('h1, h2, h3, h4, h5, h6')) {
    const base = slugify(heading.textContent ?? '');
    if (!base) continue;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    heading.id = ID_PREFIX + (n ? `${base}-${n}` : base);
  }
}

async function highlightCode(root: DocumentFragment, ctx: PreviewContext): Promise<void> {
  const jobs: Promise<void>[] = [];
  for (const code of root.querySelectorAll<HTMLElement>('pre > code[class*="language-"]')) {
    const language = /language-(\S+)/.exec(code.className)?.[1];
    if (!language) continue;
    jobs.push(
      ctx.highlight(code.textContent ?? '', language).then(
        (html) => {
          if (html !== null) code.innerHTML = html;
        },
        () => undefined,
      ),
    );
  }
  await Promise.all(jobs);
}

export const markdownPreview: PreviewProvider['render'] = async (source, ctx) => {
  const root = sanitize(md.render(source));
  taskLists(root);
  headingIds(root);
  await highlightCode(root, ctx);
  return root;
};
