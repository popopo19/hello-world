import { memo, useEffect, useRef, useState, type ReactNode } from 'react';
import { Icon } from './icons';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';

const isWeb = (url?: string) => /^https?:\/\//i.test(url ?? '');

type HastNode = { type?: string; value?: string; children?: HastNode[] };
const textOf = (n: HastNode): string => (n.type === 'text' ? (n.value ?? '') : (n.children ?? []).map(textOf).join(''));

/** Written only from a click. The window has no Node, so this uses the browser clipboard, then the old copy command. */
async function copyText(text: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* try the fallback */ }
  const box = document.createElement('textarea');
  box.value = text; box.setAttribute('readonly', ''); box.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
  document.body.appendChild(box); box.select();
  try { return document.execCommand('copy'); } catch { return false; } finally { box.remove(); }
}

function CodeBlock({ node, children }: { node?: HastNode; children?: ReactNode }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const text = (node?.children ?? []).map(textOf).join('').replace(/\n$/, ''); // the parser adds one newline at the end
  return (
    <div className="codeblock">
      <pre>{children}</pre>
      <button type="button" className="copy" aria-label="Copy code" title="Copy code" onClick={() => {
        void copyText(text).then((ok) => { setState(ok ? 'copied' : 'failed'); clearTimeout(timer.current); timer.current = setTimeout(() => setState('idle'), 1800); });
      }}><Icon name={state === 'copied' ? 'check' : 'copy'} />{state !== 'idle' && <span className="copy-note" aria-hidden>{state === 'copied' ? 'Copied' : 'Copy failed'}</span>}</button>
      <span className="sr-only" role="status">{state === 'copied' ? 'Copied' : state === 'failed' ? 'Copy failed' : ''}</span>
    </div>
  );
}

const components: Components = {
  // Opens in the user's browser. Where it goes is shown, because agents write these. Links to files lead nowhere here.
  a: ({ href, children }) => (isWeb(href) ? <a href={href} title={href} target="_blank" rel="noreferrer">{children}</a> : <span title={href}>{children}</span>),
  // Never loaded: an image address could carry project data out.
  img: ({ src, alt }) => {
    const url = typeof src === 'string' ? src : undefined;
    return isWeb(url) ? <a href={url} title={url} target="_blank" rel="noreferrer">{alt || 'Image'}</a> : <span title={url}>{alt || 'Image'}</span>;
  },
  pre: CodeBlock,
  table:({ children }) => <div className="table"><table>{children}</table></div>,
  // Markdown is always inside a page that has its own headings.
  h1: 'h3', h2: 'h4', h3: 'h5', h4: 'h6', h5: 'h6',
};
const plugins = [remarkGfm];

/** Text written by agents. Raw HTML in it is shown as text. */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return <div className="md"><ReactMarkdown remarkPlugins={plugins} components={components}>{text}</ReactMarkdown></div>;
});
