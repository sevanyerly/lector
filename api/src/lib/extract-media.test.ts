import '../test-guard';
import { describe, expect, test } from 'bun:test';
import { parseHTML } from 'linkedom';
import { pickBestSrcsetUrl, prepareDocumentMedia } from './extract-media';
import { htmlToMarkdown } from './html-to-markdown';

describe('extract-media', () => {
  test('pickBestSrcsetUrl chooses the highest desktop-friendly resolution and skips placeholders', () => {
    expect(
      pickBestSrcsetUrl(
        'data:image/svg+xml;base64,PHN2Zy8+ 100w, https://cdn.example.com/sm.jpg 320w, https://cdn.example.com/lg.jpg 1200w, https://cdn.example.com/huge.jpg 3200w',
      ),
    ).toBe('https://cdn.example.com/lg.jpg');
  });

  test('hydrates picture/source, noscript, JSON-LD ImageObject, and Next.js SSR images generically', () => {
    const svg = 'data:image/svg+xml;base64,PHN2Zy8+';
    const { document } = parseHTML(`<!doctype html>
      <html>
        <head>
          <meta property="og:image" content="/og-hero.jpg" />
          <script type="application/ld+json">
            {
              "@type": "NewsArticle",
              "image": [
                { "@type": "ImageObject", "caption": "JSON-LD photo", "contentUrl": "https://cdn.example.org/ld.jpg" }
              ]
            }
          </script>
          <script id="__NEXT_DATA__" type="application/json">
            {
              "props": {
                "image": {
                  "caption": { "text": "SSR hydrated photo" },
                  "variants": {
                    "400px": { "src": "https://cdn.example.org/small.jpg" },
                    "1200px": { "src": "https://cdn.example.org/desktop.jpg" }
                  }
                },
                "captionless": {
                  "caption": { "text": "" },
                  "variants": {
                    "800px": { "src": "https://cdn.example.org/scan.png", "width": 612, "height": 893 }
                  }
                }
              }
            }
          </script>
        </head>
        <body>
          <picture>
            <source srcset="/pic-400.jpg 400w, /pic-1000.jpg 1000w" />
            <img src="${svg}" alt="Picture photo" />
          </picture>
          <div>
            <img src="${svg}" alt="Noscript photo" />
            <noscript><img src="/noscript.jpg" alt="Noscript photo" /></noscript>
          </div>
          <img src="${svg}" alt="JSON-LD photo" />
          <img src="${svg}" alt="SSR hydrated photo" />
          <img src="${svg}" alt="" width="612" height="893" />
          <img src="${svg}" alt="Hero fallback" />
          <img src="${svg}" alt="Drop me" />
          <img src="/icon.png" width="32" height="32" alt="Tiny icon" />
          <a href="/author/jane"><img src="/jane.jpg" alt="Jane" /></a>
        </body>
      </html>`);

    prepareDocumentMedia(document, 'https://news.example.org/articles/1');

    const imgs = Array.from(document.querySelectorAll('img')).map((el) => ({
      alt: el.getAttribute('alt'),
      src: el.getAttribute('src'),
    }));

    expect(imgs).toEqual([
      { alt: 'Picture photo', src: 'https://news.example.org/pic-1000.jpg' },
      { alt: 'Noscript photo', src: 'https://news.example.org/noscript.jpg' },
      { alt: 'JSON-LD photo', src: 'https://cdn.example.org/ld.jpg' },
      { alt: 'SSR hydrated photo', src: 'https://cdn.example.org/desktop.jpg' },
      { alt: '', src: 'https://cdn.example.org/scan.png' },
      { alt: 'Hero fallback', src: 'https://news.example.org/og-hero.jpg' },
    ]);
  });

  test('htmlToMarkdown handles ordered lists, strips inline SVGs, and separates blocks/tables', () => {
    const md = htmlToMarkdown(
      '<ol><li>First</li><li>Second</li></ol><svg><title>Share</title></svg><div>Alpha</div><div>Beta</div><table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>',
    );
    expect(md).toContain('1. First\n2. Second');
    expect(md).not.toContain('Share');
    expect(md).toContain('Alpha\nBeta');
    expect(md).toContain('A | B');
    expect(md).toContain('1 | 2');
  });
});
