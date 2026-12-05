'use client';

import { Plus, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { getSetting, setSetting } from '@/lib/data-layer';
import { invalidateLookupCache, setLookupGlossLanguage } from '@/lib/dictionary-client';
import {
  availableLanguages,
  isValidLanguageCode,
  LANGUAGES,
  normalizeEnabledLanguages,
  withLanguageDisabled,
  withLanguageEnabled,
} from '@/lib/languages';
import type { LanguageCode } from '@/types/language';
import { useActiveLanguage, useEnabledLanguages } from '@/utils/hooks';
import { notifyLanguageListChanged } from '@/utils/storage';

const DEFAULT_GLOSS_LANGUAGE: LanguageCode = 'en';
const ALL_LANGUAGE_CODES = Object.keys(LANGUAGES) as LanguageCode[];

function glossLanguageLabel(code: LanguageCode): string {
  const { native, name } = LANGUAGES[code];
  return native === name ? native : `${native} (${name})`;
}

export default function LanguagesSettings() {
  const activeLang = useActiveLanguage();
  const enabledCodes = useEnabledLanguages();
  const [pending, setPending] = useState(false);
  const [adding, setAdding] = useState<LanguageCode | ''>('');
  const [glossLanguage, setGlossLanguage] = useState<LanguageCode>(DEFAULT_GLOSS_LANGUAGE);
  const [glossPending, setGlossPending] = useState(false);

  const listed = normalizeEnabledLanguages([...enabledCodes, activeLang.code]);
  const addable = availableLanguages(listed);

  useEffect(() => {
    let cancelled = false;
    getSetting<string>('glossLanguage')
      .then((stored) => {
        if (cancelled) return;
        const resolved =
          typeof stored === 'string' && isValidLanguageCode(stored)
            ? stored
            : DEFAULT_GLOSS_LANGUAGE;
        setGlossLanguage(resolved);
        setLookupGlossLanguage(resolved);
      })
      .catch((error) => {
        console.error('Could not load gloss language:', error);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function save(next: LanguageCode[], message: string) {
    setPending(true);
    try {
      await setSetting('enabledLanguages', next);
      notifyLanguageListChanged();
      toast.success(message);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not save your languages');
    } finally {
      setPending(false);
    }
  }

  async function add() {
    if (!adding) return;
    const code = adding;
    setAdding('');
    await save(withLanguageEnabled(listed, code), `${LANGUAGES[code].native} added`);
  }

  async function remove(code: LanguageCode) {
    await save(withLanguageDisabled(listed, code), `${LANGUAGES[code].native} removed`);
  }

  async function saveGlossLanguage(next: LanguageCode) {
    const previous = glossLanguage;
    setGlossLanguage(next);
    setGlossPending(true);
    try {
      await setSetting('glossLanguage', next);
      setLookupGlossLanguage(next);
      invalidateLookupCache();
      toast.success(`Translations set to ${LANGUAGES[next].native}`);
    } catch (error) {
      setGlossLanguage(previous);
      toast.error(error instanceof Error ? error.message : 'Could not save translation language');
    } finally {
      setGlossPending(false);
    }
  }

  return (
    <section className="panel p-6" data-testid="languages-settings">
      <h2 className="mb-1 text-lg font-semibold text-foreground">Languages</h2>
      <p className="mb-4 text-sm text-muted-foreground">
        The language picker lists these languages. Remove a language to shorten the list. Your
        words, texts and cards in it stay on the server.
      </p>

      <ul className="mb-4 divide-y divide-border">
        {listed.map((code) => (
          <li
            key={code}
            data-testid={`enabled-language-${code}`}
            className="flex items-center gap-3 py-2"
          >
            <span className="text-lg">{LANGUAGES[code].flag}</span>
            <span className="flex-1 text-sm text-foreground">{LANGUAGES[code].native}</span>
            {code === activeLang.code ? (
              <span className="text-xs text-muted-foreground">In use</span>
            ) : (
              <Button
                variant="ghost"
                size="icon-sm"
                disabled={pending}
                aria-label={`Remove ${LANGUAGES[code].native}`}
                data-testid={`remove-language-${code}`}
                onClick={() => remove(code)}
              >
                <X />
              </Button>
            )}
          </li>
        ))}
      </ul>

      {addable.length > 0 && (
        <div className="flex gap-2">
          <select
            value={adding}
            data-testid="add-language-select"
            onChange={(event) => setAdding(event.target.value as LanguageCode | '')}
            className="flex-1 rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground focus:border-ring focus:ring-1 focus:ring-ring focus:outline-none"
          >
            <option value="">Add a language…</option>
            {addable.map((code) => (
              <option key={code} value={code}>
                {LANGUAGES[code].native}
              </option>
            ))}
          </select>
          <Button disabled={pending || !adding} data-testid="add-language" onClick={add}>
            <Plus />
            Add
          </Button>
        </div>
      )}

      <div className="mt-6 border-t border-border pt-5">
        <label
          htmlFor="gloss-language-select"
          className="mb-1 block text-sm font-medium text-foreground"
        >
          Translation language
        </label>
        <p className="mb-3 text-sm text-muted-foreground">
          Language used for AI definitions, translations, chat explanations, and journal feedback.
        </p>
        <select
          id="gloss-language-select"
          value={glossLanguage}
          disabled={glossPending}
          data-testid="gloss-language-select"
          onChange={(event) => void saveGlossLanguage(event.target.value as LanguageCode)}
          className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground focus:border-ring focus:ring-1 focus:ring-ring focus:outline-none sm:max-w-xs"
        >
          {ALL_LANGUAGE_CODES.map((code) => (
            <option key={code} value={code}>
              {LANGUAGES[code].flag} {glossLanguageLabel(code)}
            </option>
          ))}
        </select>
      </div>
    </section>
  );
}
