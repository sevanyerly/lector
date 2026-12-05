import type { parseHTML } from 'linkedom';

type DomDocument = ReturnType<typeof parseHTML>['document'];

const MAX_EMBEDDED_JSON_BYTES = 2 * 1024 * 1024;
const MAX_JSON_WALK_DEPTH = 25;
const TINY_ICON_MAX_PX = 80;

const LAZY_SRC_ATTRS = [
  'data-src',
  'data-lazy-src',
  'data-original',
  'data-src-retina',
  'data-url',
  'data-image-src',
] as const;

const LAZY_SRCSET_ATTRS = ['data-srcset', 'data-lazy-srcset', 'srcset'] as const;

const PLACEHOLDER_URL_RE =
  /^(?:data:image\/(?:svg\+xml|gif|png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB)|(?:https?:)?\/\/[^?#]+\/(?:blank|spacer|transparent|pixel|1x1)\.(?:gif|png|svg)(?:[?#]|$))/i;

const AUTHOR_HREF_RE = /\/(?:autoren?|authors?|redaktion|journalist|byline|profile|users?)\//i;
const AVATAR_CLASS_RE = /\b(?:avatar|author-photo|byline-image)\b/i;

function isPlaceholderImageSrc(src: string | null | undefined): boolean {
  if (!src) return true;
  const trimmed = src.trim();
  return !trimmed || PLACEHOLDER_URL_RE.test(trimmed);
}

function resolveHttpUrl(raw: string, baseUrl: string): string | null {
  try {
    const resolved = new URL(raw, baseUrl);
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return null;
    return resolved.toString();
  } catch {
    return null;
  }
}

/**
 * Pick the best candidate from an HTML `srcset` attribute: prefers the largest
 * declared width (capped around desktop reading width when possible, otherwise
 * the highest available resolution), skipping placeholder URLs.
 */
export function pickBestSrcsetUrl(srcset: string | null | undefined): string | null {
  if (!srcset) return null;
  const candidates: Array<{ url: string; width: number }> = [];
  for (const part of srcset.split(',')) {
    const tokens = part.trim().split(/\s+/);
    const url = tokens[0];
    if (!url || isPlaceholderImageSrc(url)) continue;
    const descriptor = tokens[1] || '';
    const widthMatch = descriptor.match(/^(\d+)w$/i);
    const densityMatch = descriptor.match(/^(\d+(?:\.\d+)?)x$/i);
    const width = widthMatch
      ? parseInt(widthMatch[1], 10)
      : densityMatch
        ? Math.round(parseFloat(densityMatch[1]) * 600)
        : 0;
    candidates.push({ url, width });
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.width - a.width);
  const desktopFit = candidates.find((c) => c.width > 0 && c.width <= 1400);
  return (desktopFit ?? candidates[0]).url;
}

function extractNoscriptImgSrc(element: {
  nextElementSibling?: unknown;
  previousElementSibling?: unknown;
}): string | null {
  type Sibling = {
    tagName?: string;
    innerHTML?: string;
    textContent?: string;
    remove?: () => void;
  };
  const candidates = [
    element.nextElementSibling as Sibling | null | undefined,
    element.previousElementSibling as Sibling | null | undefined,
  ];
  for (const node of candidates) {
    if (!node || String(node.tagName || '').toLowerCase() !== 'noscript') continue;
    const raw = node.innerHTML || node.textContent || '';
    const match = raw.match(/<img[^>]+src=["']([^"']+)["']/i);
    if (match?.[1] && !isPlaceholderImageSrc(match[1])) {
      node.remove?.();
      return match[1];
    }
  }
  return null;
}

function isTinyIcon(img: { getAttribute: (name: string) => string | null }): boolean {
  const w = parseInt(img.getAttribute('width') || '', 10);
  const h = parseInt(img.getAttribute('height') || '', 10);
  return (w > 0 && w <= TINY_ICON_MAX_PX) || (h > 0 && h <= TINY_ICON_MAX_PX);
}

function isAuthorAvatar(img: {
  getAttribute: (name: string) => string | null;
  closest?: (selector: string) => { getAttribute: (name: string) => string | null } | null;
}): boolean {
  const href = img.closest?.('a[href]')?.getAttribute('href') || '';
  if (AUTHOR_HREF_RE.test(href)) return true;
  const cls = img.getAttribute('class') || '';
  return AVATAR_CLASS_RE.test(cls);
}

function numericSizeHint(key: string): number {
  const match = key.match(/(\d+)/);
  return match ? parseInt(match[1], 10) : 0;
}

function pickImageUrlFromObject(obj: Record<string, unknown>, pageUrl: string): string | null {
  for (const key of ['contentUrl', 'src', 'url', 'imageUrl', 'originalUrl'] as const) {
    const val = obj[key];
    if (typeof val === 'string' && !isPlaceholderImageSrc(val)) {
      const resolved = resolveHttpUrl(val, pageUrl);
      if (resolved) return resolved;
    }
  }
  for (const mapKey of ['variants', 'renditions', 'sizes'] as const) {
    const map = obj[mapKey];
    if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
    const entries = Object.entries(map as Record<string, unknown>)
      .map(([k, v]) => ({ key: k, size: numericSizeHint(k), value: v }))
      .sort((a, b) => b.size - a.size);
    const ordered = [
      ...entries.filter((e) => e.size > 0 && e.size <= 1400),
      ...entries.filter((e) => e.size === 0 || e.size > 1400),
    ];
    for (const { value } of ordered) {
      if (typeof value === 'string' && !isPlaceholderImageSrc(value)) {
        const resolved = resolveHttpUrl(value, pageUrl);
        if (resolved) return resolved;
      }
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const rec = value as Record<string, unknown>;
        const src = rec.src ?? rec.url ?? rec.contentUrl;
        if (typeof src === 'string' && !isPlaceholderImageSrc(src)) {
          const resolved = resolveHttpUrl(src, pageUrl);
          if (resolved) return resolved;
        }
      }
    }
  }
  return null;
}

function extractCaptionKey(record: Record<string, unknown>): string | null {
  const raw =
    typeof record.caption === 'string'
      ? record.caption
      : record.caption && typeof record.caption === 'object'
        ? (record.caption as Record<string, unknown>).text
        : typeof record.alt === 'string'
          ? record.alt
          : typeof record.description === 'string' && record['@type'] === 'ImageObject'
            ? record.description
            : undefined;
  if (typeof raw !== 'string') return null;
  const normalized = raw.replace(/\s+/g, ' ').trim();
  return normalized.length > 0 ? normalized : null;
}

interface EmbeddedImageCandidate {
  url: string;
  caption: string | null;
  width: number | null;
  height: number | null;
  aspectRatio: number | null;
}

function extractDimensionsFromObject(obj: Record<string, unknown>): {
  width: number | null;
  height: number | null;
  aspectRatio: number | null;
} {
  const num = (v: unknown) =>
    typeof v === 'number' && Number.isFinite(v) && v > 0
      ? v
      : typeof v === 'string' && /^\d+(?:\.\d+)?$/.test(v)
        ? parseFloat(v)
        : null;

  let width = num(obj.width);
  let height = num(obj.height);
  let aspectRatio = num(obj.aspectRatio);

  for (const mapKey of ['variants', 'renditions', 'sizes'] as const) {
    const map = obj[mapKey];
    if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
    for (const value of Object.values(map as Record<string, unknown>)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const rec = value as Record<string, unknown>;
      const vw = num(rec.width);
      const vh = num(rec.height);
      if (vw && vh && (!width || vw > width)) {
        width = vw;
        height = vh;
      }
      if (!aspectRatio) aspectRatio = num(rec.aspectRatio);
    }
  }

  if (!aspectRatio && width && height) {
    aspectRatio = width / height;
  }
  return { width, height, aspectRatio };
}

function isExplicitImageRecord(record: Record<string, unknown>): boolean {
  if (record['@type'] === 'ImageObject' || record.type === 'image') return true;
  if (record.variants && typeof record.variants === 'object') return true;
  if (record.renditions && typeof record.renditions === 'object') return true;
  return false;
}

/**
 * Scan standard embedded JSON metadata (`application/ld+json` Schema.org
 * ImageObjects and Next.js `__NEXT_DATA__`) to collect real image candidates
 * (keyed by caption/alt and by natural dimensions/aspect ratio) when SSR HTML
 * emits placeholder `<img>` elements.
 */
function extractEmbeddedImages(
  document: DomDocument,
  pageUrl: string,
): {
  byCaption: Map<string, string>;
  candidates: EmbeddedImageCandidate[];
} {
  const byCaption = new Map<string, string>();
  const candidates: EmbeddedImageCandidate[] = [];
  const seenUrls = new Set<string>();
  const scripts = Array.from(
    document.querySelectorAll('script[type="application/ld+json"], script#__NEXT_DATA__'),
  );

  const visit = (node: unknown, depth: number) => {
    if (depth > MAX_JSON_WALK_DEPTH || !node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }
    const record = node as Record<string, unknown>;
    const key = extractCaptionKey(record);
    if (key || isExplicitImageRecord(record)) {
      const url = pickImageUrlFromObject(record, pageUrl);
      if (url) {
        if (key && !byCaption.has(key)) byCaption.set(key, url);
        if (!seenUrls.has(url)) {
          seenUrls.add(url);
          const dims = extractDimensionsFromObject(record);
          candidates.push({ url, caption: key, ...dims });
        }
      }
    }
    for (const value of Object.values(record)) visit(value, depth + 1);
  };

  for (const script of scripts) {
    const raw = script.textContent;
    if (!raw || raw.length > MAX_EMBEDDED_JSON_BYTES) continue;
    try {
      visit(JSON.parse(raw), 0);
    } catch {
      // Ignore malformed JSON-LD or inline scripts.
    }
  }
  return { byCaption, candidates };
}

function matchEmbeddedByDimensions(
  img: { getAttribute: (name: string) => string | null },
  candidates: readonly EmbeddedImageCandidate[],
  usedUrls: ReadonlySet<string>,
): string | null {
  const w = parseInt(img.getAttribute('width') || '', 10);
  const h = parseInt(img.getAttribute('height') || '', 10);
  if (!(w > 0 && h > 0)) return null;

  // 1. Exact width + height match first.
  for (const c of candidates) {
    if (usedUrls.has(c.url)) continue;
    if (c.width === w && c.height === h) return c.url;
  }
  // 2. Close aspect-ratio match (handles responsive width scaling like 1200x710 vs 1368x809).
  const ratio = w / h;
  for (const c of candidates) {
    if (usedUrls.has(c.url) || !c.aspectRatio) continue;
    if (Math.abs(c.aspectRatio - ratio) <= 0.015) return c.url;
  }
  return null;
}

function pictureSourceUrl(img: {
  parentElement?: {
    tagName?: string;
    querySelectorAll?: (
      selector: string,
    ) => Iterable<{ getAttribute: (name: string) => string | null }>;
  } | null;
}): string | null {
  const parent = img.parentElement;
  if (
    !parent ||
    String(parent.tagName || '').toLowerCase() !== 'picture' ||
    !parent.querySelectorAll
  ) {
    return null;
  }
  for (const source of Array.from(parent.querySelectorAll('source'))) {
    for (const attr of LAZY_SRCSET_ATTRS) {
      const picked = pickBestSrcsetUrl(source.getAttribute(attr));
      if (picked) return picked;
    }
  }
  return null;
}

/**
 * Hydrate lazy-loaded images, resolve relative media/link URLs, and drop UI
 * icons / author avatars before Readability parses the DOM.
 */
export function prepareDocumentMedia(document: DomDocument, pageUrl: string): void {
  const ogMeta =
    document.querySelector('meta[property="og:image"]') ||
    document.querySelector('meta[name="twitter:image:src"]') ||
    document.querySelector('meta[name="twitter:image"]');
  const ogRaw = ogMeta?.getAttribute('content')?.trim() || '';
  const ogImage = ogRaw ? resolveHttpUrl(ogRaw, pageUrl) : null;
  const embedded = extractEmbeddedImages(document, pageUrl);
  const usedUrls = new Set<string>();
  let usedOgImage = false;

  for (const img of Array.from(document.querySelectorAll('img'))) {
    if (img.closest?.('noscript')) continue;
    if (isTinyIcon(img) || isAuthorAvatar(img)) {
      img.remove();
      continue;
    }

    let src = img.getAttribute('src')?.trim() || '';
    if (isPlaceholderImageSrc(src)) {
      const altKey = (img.getAttribute('alt') || '').replace(/\s+/g, ' ').trim();
      let lazy: string | null = null;
      for (const attr of LAZY_SRC_ATTRS) {
        const candidate = img.getAttribute(attr);
        if (candidate && !isPlaceholderImageSrc(candidate)) {
          lazy = candidate;
          break;
        }
      }
      if (!lazy) {
        for (const attr of LAZY_SRCSET_ATTRS) {
          const picked = pickBestSrcsetUrl(img.getAttribute(attr));
          if (picked) {
            lazy = picked;
            break;
          }
        }
      }
      if (!lazy) lazy = pictureSourceUrl(img);
      if (!lazy) lazy = extractNoscriptImgSrc(img);
      if (!lazy && altKey) lazy = embedded.byCaption.get(altKey) ?? null;
      if (!lazy) lazy = matchEmbeddedByDimensions(img, embedded.candidates, usedUrls);

      if (lazy && !isPlaceholderImageSrc(lazy)) {
        src = lazy;
      } else if (ogImage && !usedOgImage) {
        src = ogImage;
        usedOgImage = true;
      } else {
        img.remove();
        continue;
      }
    }

    const resolved = resolveHttpUrl(src, pageUrl);
    if (resolved) {
      usedUrls.add(resolved);
      img.setAttribute('src', resolved);
      for (const attr of [...LAZY_SRC_ATTRS, ...LAZY_SRCSET_ATTRS]) {
        img.removeAttribute(attr);
      }
    } else if (/^data:image\//i.test(src)) {
      img.remove();
    }
  }

  for (const anchor of Array.from(document.querySelectorAll('a[href]'))) {
    const href = anchor.getAttribute('href')?.trim();
    if (!href || href.startsWith('#')) continue;
    const resolved = resolveHttpUrl(href, pageUrl);
    if (resolved) anchor.setAttribute('href', resolved);
  }
}
