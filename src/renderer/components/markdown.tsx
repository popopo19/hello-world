import { memo } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';

const isWeb = (url?: string) => /^https?:\/\//i.test(url ?? '');

const components: Components = {
  // Opens in the user's browser. Where it goes is shown, because agents write these. Links to files lead nowhere here.
  a: ({ href, children }) => (isWeb(href) ? <a href={href} title={href} target="_blank" rel="noreferrer">{children}</a> : <span title={href}>{children}</span>),
  // Never loaded: an image address could carry project data out.
  img: ({ src, alt }) => {
    const url = typeof src === 'string' ? src : undefined;
    return isWeb(url) ? <a href={url} title={url} target="_blank" rel="noreferrer">{alt || 'Image'}</a> : <span title={url}>{alt || 'Image'}</span>;
  },
  table: ({ children }) => <div className="table"><table>{children}</table></div>,
  // Markdown is always inside a page that has its own headings.
  h1: 'h3', h2: 'h4', h3: 'h5', h4: 'h6', h5: 'h6',
};
const plugins = [remarkGfm];

/** Text written by agents. Raw HTML in it is shown as text. */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return <div className="md"><ReactMarkdown remarkPlugins={plugins} components={components}>{text}</ReactMarkdown></div>;
});
