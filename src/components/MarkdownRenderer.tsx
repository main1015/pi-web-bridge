import { useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Check, Copy, ImageOff } from 'lucide-react';

interface MarkdownRendererProps {
  content: string;
  onPreviewImage?: (src: string, alt?: string) => void;
}

function resolveMarkdownImageSrc(rawSrc?: string): string {
  const src = (rawSrc ?? '').trim();
  if (!src) return '';
  if (
    src.startsWith('data:image/') ||
    src.startsWith('http://') ||
    src.startsWith('https://') ||
    src.startsWith('/api/workspace/raw') ||
    src.startsWith('/assets/')
  ) {
    return src;
  }
  const cleanRel = src.replace(/^\.\/+/, '');
  return `/api/workspace/raw?path=${encodeURIComponent(cleanRel)}`;
}

function MarkdownImage({
  src,
  alt,
  onPreviewImage,
}: {
  src?: string;
  alt?: string;
  onPreviewImage?: (resolvedSrc: string, alt?: string) => void;
}) {
  const [failed, setFailed] = useState(false);
  const resolved = resolveMarkdownImageSrc(src);

  if (!resolved || failed) {
    return (
      <span className="inline-flex items-center gap-2 px-3 py-2 my-2 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-100/80 dark:bg-slate-900/70 text-xs text-slate-500 dark:text-slate-400">
        <ImageOff className="w-3.5 h-3.5 shrink-0" />
        <span className="font-mono truncate">{alt || src || '图片无法加载'}</span>
      </span>
    );
  }

  return (
    <button
      type="button"
      onClick={() => onPreviewImage?.(resolved, alt)}
      title={alt ? `${alt} · 点击放大查看` : '点击放大查看'}
      className="block my-2.5 rounded-xl overflow-hidden border border-slate-200 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 hover:border-slate-400 dark:hover:border-slate-600 transition-colors text-left"
    >
      <img
        src={resolved}
        alt={alt || '对话图片'}
        referrerPolicy="no-referrer"
        onError={() => setFailed(true)}
        className="max-h-80 max-w-full object-contain block"
      />
      {alt && (
        <span className="block px-2.5 py-1 border-t border-slate-200 dark:border-slate-800 text-[11px] text-slate-500 dark:text-slate-400 truncate">
          {alt}
        </span>
      )}
    </button>
  );
}

function CodeBlock({
  className,
  children,
}: {
  className?: string;
  children: React.ReactNode;
}) {
  const [copied, setCopied] = useState(false);
  const match = /language-(\w+)/.exec(className || '');
  const lang = match ? match[1] : '';
  const codeText = String(children).replace(/\n$/, '');

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(codeText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard API unavailable
    }
  };

  return (
    <div className="my-3 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-950 text-slate-100 overflow-hidden">
      <div className="flex items-center justify-between px-3 py-1.5 border-b border-slate-800 bg-slate-900/80 text-xs text-slate-400">
        <span className="font-mono">{lang || 'code'}</span>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded text-slate-300 hover:text-white hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0"
        >
          {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      <pre className="p-3.5 overflow-x-auto text-[13px] leading-relaxed font-mono">
        <code>{codeText}</code>
      </pre>
    </div>
  );
}

export function MarkdownRenderer({ content, onPreviewImage }: MarkdownRendererProps) {
  return (
    <div className="text-[15px] leading-relaxed text-slate-800 dark:text-slate-200 space-y-3 break-words">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        urlTransform={(url) => {
          if (url.startsWith('data:image/')) return url;
          if (/^(https?:|\/|\.)/i.test(url)) return url;
          return url;
        }}
        components={{
          h1: ({ children }) => (
            <h1 className="text-lg font-semibold text-slate-900 dark:text-slate-50 mt-4 mb-2">
              {children}
            </h1>
          ),
          h2: ({ children }) => (
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-50 mt-3.5 mb-1.5">
              {children}
            </h2>
          ),
          h3: ({ children }) => (
            <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100 mt-3 mb-1">
              {children}
            </h3>
          ),
          p: ({ children }) => <p className="leading-relaxed">{children}</p>,
          ul: ({ children }) => <ul className="list-disc pl-5 space-y-1">{children}</ul>,
          ol: ({ children }) => <ol className="list-decimal pl-5 space-y-1">{children}</ol>,
          li: ({ children }) => <li className="leading-relaxed">{children}</li>,
          a: ({ href, children }) => (
            <a
              href={href}
              target="_blank"
              rel="noreferrer"
              className="underline decoration-slate-400 underline-offset-2 hover:text-slate-950 dark:hover:text-white"
            >
              {children}
            </a>
          ),
          img: ({ src, alt }) => (
            <MarkdownImage src={src} alt={alt} onPreviewImage={onPreviewImage} />
          ),
          blockquote: ({ children }) => (
            <blockquote className="px-3.5 py-2 rounded-md border border-slate-200 dark:border-slate-800 bg-slate-100/70 dark:bg-slate-900/60 text-slate-700 dark:text-slate-300">
              {children}
            </blockquote>
          ),
          table: ({ children }) => (
            <div className="overflow-x-auto my-3 border border-slate-200 dark:border-slate-800 rounded-lg">
              <table className="w-full text-sm text-left border-collapse">{children}</table>
            </div>
          ),
          thead: ({ children }) => (
            <thead className="bg-slate-100 dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-b border-slate-200 dark:border-slate-800">
              {children}
            </thead>
          ),
          th: ({ children }) => <th className="px-3 py-2 font-medium">{children}</th>,
          td: ({ children }) => (
            <td className="px-3 py-2 border-t border-slate-200 dark:border-slate-800">{children}</td>
          ),
          code: ({ className, children }) => {
            const isBlock = Boolean(className) || String(children).includes('\n');
            if (isBlock) {
              return <CodeBlock className={className}>{children}</CodeBlock>;
            }
            return (
              <code className="px-1.5 py-0.5 mx-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-900 dark:text-slate-100 font-mono text-[13px] border border-slate-200/70 dark:border-slate-700/70">
                {children}
              </code>
            );
          },
          pre: ({ children }) => <>{children}</>,
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}
