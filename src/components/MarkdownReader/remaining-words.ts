import {
  foldWord,
  lookupByVocabKeys,
  tokenize,
  type LanguageConfig,
  type WordSegmentation,
} from '@/lib/languages';
import type { WordState } from '@/types';

function stripMarkdownNonProse(text: string): string {
  return text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/gi, ' ');
}

export function collectRemainingNewWords(
  textContent: string,
  pack: LanguageConfig,
  knownWordsMap: Map<string, WordState>,
  segmentation?: WordSegmentation | null,
): string[] {
  const seen = new Set<string>();
  const words: string[] = [];
  const prose = stripMarkdownNonProse(textContent);

  for (const token of tokenize(prose, pack, segmentation)) {
    if (!token.isWord) continue;
    const state = lookupByVocabKeys(knownWordsMap, token.text, pack);
    if (state !== undefined && state !== 'new') continue;
    const folded = foldWord(token.text, pack);
    if (!folded || seen.has(folded)) continue;
    seen.add(folded);
    words.push(folded);
  }

  return words;
}
