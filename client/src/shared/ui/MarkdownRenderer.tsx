import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { renderMarkdownHtml } from '../markdown/renderMarkdownHtml';
import InlineSpinner from './InlineSpinner';

type MarkdownImageMode = 'default' | 'preview' | 'lazy';
type MarkdownLinkMode = 'default' | 'external' | 'text';

interface MarkdownRendererProps {
  children: string;
  allowRawHtml?: boolean;
  enableGfm?: boolean;
  imageMode?: MarkdownImageMode;
  imageClassName?: string;
  showImageLoadStatus?: boolean;
  linkMode?: MarkdownLinkMode;
  linkTextClassName?: string;
  previewImageTitle?: string;
  onPreviewImage?: (src: string, alt: string) => void;
}

interface MarkdownStatusImageProps {
  src: string;
  alt: string;
  width?: string;
  height?: string;
  className?: string;
  style?: CSSProperties;
  imageMode: MarkdownImageMode;
  previewEnabled: boolean;
  previewImageTitle: string;
  onPreview?: () => void;
  onKeyDown?: (event: KeyboardEvent<HTMLImageElement>) => void;
}

// 渲染带加载中与加载失败占位的 Markdown 图片，适用于远程公告等网络图片场景。
function MarkdownStatusImage({
  src,
  alt,
  width,
  height,
  className,
  style,
  imageMode,
  previewEnabled,
  previewImageTitle,
  onPreview,
  onKeyDown,
}: MarkdownStatusImageProps) {
  const imgRef = useRef<HTMLImageElement>(null);
  const [status, setStatus] = useState<'loading' | 'loaded' | 'error'>(src ? 'loading' : 'error');
  const [retryCount, setRetryCount] = useState(0);

  useLayoutEffect(() => {
    if (!src) {
      setStatus('error');
      return;
    }
    const image = imgRef.current;
    if (image?.complete && image.naturalWidth > 0) {
      setStatus('loaded');
      return;
    }
    setStatus('loading');
  }, [src, retryCount]);

  if (status === 'error') {
    return (
      <span className="markdown-image-status is-error">
        <span>图片加载失败</span>
        {src ? (
          <button
            type="button"
            className="text-button markdown-image-retry"
            onClick={() => setRetryCount((count) => count + 1)}
          >
            重试
          </button>
        ) : null}
      </span>
    );
  }

  return (
    <>
      {status === 'loading' ? (
        <span className="markdown-image-status">
          <InlineSpinner />
          <span>正在加载图片…</span>
        </span>
      ) : null}
      <img
        key={`${src}:${retryCount}`}
        ref={imgRef}
        src={src}
        alt={alt}
        width={width}
        height={height}
        className={[className, status === 'loading' ? 'markdown-image-hidden' : ''].filter(Boolean).join(' ') || undefined}
        style={style}
        loading={imageMode === 'lazy' ? 'lazy' : undefined}
        decoding={imageMode === 'lazy' ? 'async' : undefined}
        role={status === 'loaded' && previewEnabled ? 'button' : undefined}
        tabIndex={status === 'loaded' && previewEnabled ? 0 : undefined}
        title={status === 'loaded' && previewEnabled ? previewImageTitle : undefined}
        onClick={status === 'loaded' && previewEnabled ? onPreview : undefined}
        onKeyDown={status === 'loaded' && previewEnabled ? onKeyDown : undefined}
        onLoad={() => setStatus('loaded')}
        onError={() => setStatus('error')}
      />
    </>
  );
}

function normalizeExternalUrl(value: string | undefined) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  return /^www\./i.test(raw) ? `https://${raw}` : raw;
}

function isExternalHttpUrl(value: string) {
  return /^https?:\/\//i.test(value);
}

function openExternal(url: string) {
  if (window.yibiao?.openExternal) {
    void window.yibiao.openExternal(url);
    return;
  }

  window.open(url, '_blank', 'noopener,noreferrer');
}

function getElementClassName(element: Element) {
  return element.getAttribute('class') || undefined;
}

// 将 HTML 内联样式转换为 React 可直接使用的样式对象。
function getElementStyle(element: Element): CSSProperties | undefined {
  const declaration = (element as HTMLElement).style;
  if (!declaration.length) return undefined;

  return Object.fromEntries(Array.from(declaration).map((property) => [
    property.startsWith('--')
      ? property
      : property.replace(/^-ms-/, 'ms-').replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase()),
    declaration.getPropertyValue(property).trim(),
  ])) as CSSProperties;
}

function childrenFromDom(nodes: ChildNode[], renderNode: (node: ChildNode, index: number) => ReactNode) {
  return nodes.map((node, index) => renderNode(node, index));
}

function MarkdownRenderer({
  children,
  allowRawHtml = true,
  enableGfm = true,
  imageMode = 'default',
  imageClassName,
  showImageLoadStatus = false,
  linkMode = 'external',
  linkTextClassName,
  previewImageTitle = '点击放大查看',
  onPreviewImage,
}: MarkdownRendererProps) {
  const html = useMemo(() => renderMarkdownHtml(children, { allowRawHtml, enableGfm }), [allowRawHtml, children, enableGfm]);

  const content = useMemo(() => {
    const document = new DOMParser().parseFromString(`<div>${html}</div>`, 'text/html');
    const root = document.body.firstElementChild;
    const renderNode = (node: ChildNode, index: number): ReactNode => {
      if (node.nodeType === Node.TEXT_NODE) return node.textContent || '';
      if (node.nodeType !== Node.ELEMENT_NODE) return null;

      const element = node as Element;
      const tag = element.tagName.toLowerCase();
      const childNodes = Array.from(element.childNodes);
      const renderedChildren = childrenFromDom(childNodes, renderNode);
      const className = getElementClassName(element);
      const style = getElementStyle(element);
      const key = `${tag}-${index}`;

      if (tag === 'br') return <br key={key} />;
      if (tag === 'hr') return <hr key={key} />;
      if (tag === 'a') {
        const href = element.getAttribute('href') || '';
        const externalUrl = normalizeExternalUrl(href);
        if (linkMode === 'text') {
          return <span key={key} className={linkTextClassName}>{renderedChildren}</span>;
        }

        const isExternal = linkMode === 'external' && isExternalHttpUrl(externalUrl);
        return (
          <a
            key={key}
            className={className}
            style={style}
            href={isExternal ? externalUrl : href}
            rel={isExternal ? 'noreferrer' : undefined}
            target={isExternal ? '_blank' : undefined}
            onClick={(event) => {
              if (!isExternal) return;
              event.preventDefault();
              event.stopPropagation();
              openExternal(externalUrl);
            }}
          >
            {renderedChildren}
          </a>
        );
      }

      if (tag === 'img') {
        const src = element.getAttribute('src') || '';
        const alt = element.getAttribute('alt') || '正文图片';
        const mergedClassName = [className, imageClassName].filter(Boolean).join(' ') || undefined;
        const previewEnabled = imageMode === 'preview' && Boolean(src) && Boolean(onPreviewImage);
        const handlePreview = () => {
          if (previewEnabled) onPreviewImage?.(src, alt);
        };
        const handleKeyDown = (event: KeyboardEvent<HTMLImageElement>) => {
          if (!previewEnabled || (event.key !== 'Enter' && event.key !== ' ')) return;
          event.preventDefault();
          handlePreview();
        };

        if (showImageLoadStatus) {
          return (
            <MarkdownStatusImage
              key={key}
              src={src}
              alt={alt}
              width={element.getAttribute('width') || undefined}
              height={element.getAttribute('height') || undefined}
              className={mergedClassName}
              style={style}
              imageMode={imageMode}
              previewEnabled={previewEnabled}
              previewImageTitle={previewImageTitle}
              onPreview={previewEnabled ? handlePreview : undefined}
              onKeyDown={previewEnabled ? handleKeyDown : undefined}
            />
          );
        }

        return (
          <img
            key={key}
            src={src}
            alt={alt}
            width={element.getAttribute('width') || undefined}
            height={element.getAttribute('height') || undefined}
            className={mergedClassName}
            style={style}
            loading={imageMode === 'lazy' ? 'lazy' : undefined}
            decoding={imageMode === 'lazy' ? 'async' : undefined}
            role={previewEnabled ? 'button' : undefined}
            tabIndex={previewEnabled ? 0 : undefined}
            title={previewEnabled ? previewImageTitle : undefined}
            onClick={previewEnabled ? handlePreview : undefined}
            onKeyDown={previewEnabled ? handleKeyDown : undefined}
          />
        );
      }

      if (tag === 'input' && (element.getAttribute('type') || '').toLowerCase() === 'checkbox') {
        return (
          <input
            key={key}
            id={element.getAttribute('id') || undefined}
            type="checkbox"
            checked={element.hasAttribute('checked')}
            disabled
            readOnly
            className={className}
          />
        );
      }

      const props = { key, className, style };
      if (tag === 'p') {
        const isFigureCaption = /^图[:：]/.test((element.textContent || '').trim());
        return <p {...props} className={[className, isFigureCaption ? 'markdown-figure-caption' : ''].filter(Boolean).join(' ') || undefined}>{renderedChildren}</p>;
      }

      if (tag === 'h1') return <h1 {...props}>{renderedChildren}</h1>;
      if (tag === 'h2') return <h2 {...props}>{renderedChildren}</h2>;
      if (tag === 'h3') return <h3 {...props}>{renderedChildren}</h3>;
      if (tag === 'h4') return <h4 {...props}>{renderedChildren}</h4>;
      if (tag === 'h5') return <h5 {...props}>{renderedChildren}</h5>;
      if (tag === 'h6') return <h6 {...props}>{renderedChildren}</h6>;
      if (tag === 'strong') return <strong {...props}>{renderedChildren}</strong>;
      if (tag === 'b') return <b {...props}>{renderedChildren}</b>;
      if (tag === 'em') return <em {...props}>{renderedChildren}</em>;
      if (tag === 'i') return <i {...props}>{renderedChildren}</i>;
      if (tag === 'del') return <del {...props}>{renderedChildren}</del>;
      if (tag === 's') return <s {...props}>{renderedChildren}</s>;
      if (tag === 'ul') return <ul {...props}>{renderedChildren}</ul>;
      if (tag === 'ol') return <ol {...props}>{renderedChildren}</ol>;
      if (tag === 'li') return <li {...props}>{renderedChildren}</li>;
      if (tag === 'table') {
        return (
          <div key={key} className="markdown-table-scroll">
            <table className={className} style={style}>{renderedChildren}</table>
          </div>
        );
      }
      if (tag === 'thead') return <thead {...props}>{renderedChildren}</thead>;
      if (tag === 'tbody') return <tbody {...props}>{renderedChildren}</tbody>;
      if (tag === 'tr') return <tr {...props}>{renderedChildren}</tr>;
      if (tag === 'th') return <th {...props}>{renderedChildren}</th>;
      if (tag === 'td') return <td {...props}>{renderedChildren}</td>;
      if (tag === 'blockquote') return <blockquote {...props}>{renderedChildren}</blockquote>;
      if (tag === 'pre') return <pre {...props}>{renderedChildren}</pre>;
      if (tag === 'code') return <code {...props}>{renderedChildren}</code>;
      if (tag === 'mark') return <mark {...props}>{renderedChildren}</mark>;
      if (tag === 'small') return <small {...props}>{renderedChildren}</small>;
      if (tag === 'sub') return <sub {...props}>{renderedChildren}</sub>;
      if (tag === 'sup') return <sup {...props}>{renderedChildren}</sup>;
      if (tag === 'label') return <label {...props} htmlFor={element.getAttribute('for') || undefined}>{renderedChildren}</label>;
      if (tag === 'u') return <u {...props}>{renderedChildren}</u>;
      if (tag === 'center') return <div {...props} style={{ textAlign: 'center', ...style }}>{renderedChildren}</div>;
      if (tag === 'font') {
        const color = element.getAttribute('color') || undefined;
        const mergedStyle = color || style ? { ...(color ? { color } : {}), ...style } : undefined;
        return <span {...props} style={mergedStyle}>{renderedChildren}</span>;
      }
      if (tag === 'span') return <span {...props}>{renderedChildren}</span>;
      if (tag === 'div') return <div {...props}>{renderedChildren}</div>;
      if (tag === 'section') return <section {...props}>{renderedChildren}</section>;
      if (tag === 'article') return <article {...props}>{renderedChildren}</article>;

      return <span key={key} style={style}>{renderedChildren}</span>;
    };

    return Array.from(root?.childNodes || []).map((node, index) => renderNode(node, index));
  }, [enableGfm, html, imageClassName, imageMode, linkMode, linkTextClassName, onPreviewImage, previewImageTitle, showImageLoadStatus]);

  return <>{content}</>;
}

export default MarkdownRenderer;
