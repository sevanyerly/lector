import { describe, expect, it } from 'vitest';
import { getLanguageConfig } from '@/lib/languages';
import type { WordState } from '@/types';
import { collectRemainingNewWords } from './remaining-words';

describe('collectRemainingNewWords', () => {
  const de = getLanguageConfig('de');
  const en = getLanguageConfig('en');

  it('returns unique folded new words and skips learning, known, and ignored states', () => {
    const known = new Map<string, WordState>([
      ['der', 'known'],
      ['hund', 'level1'],
      ['katze', 'level2'],
      ['vogel', 'level3'],
      ['fisch', 'level4'],
      ['max', 'ignored'],
      ['haus', 'new'],
    ]);

    const result = collectRemainingNewWords(
      'Der Hund, die Katze, der Vogel, der Fisch und Max laufen im Haus. Haus und Garten!',
      de,
      known,
    );

    expect(result).toEqual(['die', 'und', 'laufen', 'im', 'haus', 'garten']);
  });

  it('returns an empty array when no new words remain', () => {
    const known = new Map<string, WordState>([
      ['hallo', 'known'],
      ['welt', 'level1'],
    ]);

    expect(collectRemainingNewWords('Hallo Welt!', de, known)).toEqual([]);
  });

  it('strips markdown image and link URLs while keeping visible link labels', () => {
    const known = new Map<string, WordState>();
    const markdown =
      '![Caption text](https://image.example.ch/photo.jpg)\n\nRead [this story](https://example.ch/story) at https://example.ch/raw.';

    const result = collectRemainingNewWords(markdown, en, known);

    expect(result).toEqual(['read', 'this', 'story', 'at']);
  });

  it('preserves English contractions and folds curly apostrophes', () => {
    const known = new Map<string, WordState>([["it's", 'known']]);
    const result = collectRemainingNewWords("Don’t worry, don't panic — it's fine.", en, known);

    expect(result).toEqual(["don't", 'worry', 'panic', 'fine']);
  });
});
