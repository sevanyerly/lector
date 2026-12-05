import { test, expect, Page } from '@playwright/test';
import { apiUrl } from './api';

const TEST_TITLE = 'Mark Remaining Known Test';
const LESSON_TEXT = 'Alpha beta gamma delta alpha.';

async function createLesson(page: Page): Promise<{ collectionId: string; lessonId: string }> {
  const colRes = await page.request.post(apiUrl('/api/collections'), {
    data: { title: TEST_TITLE, language: 'af' },
  });
  const { id: collectionId } = await colRes.json();

  await page.request.post(apiUrl(`/api/collections/${collectionId}/lessons`), {
    data: { title: 'Lesson 1', textContent: LESSON_TEXT },
  });

  const lessonsRes = await page.request.get(apiUrl(`/api/collections/${collectionId}/lessons`));
  const lessons = await lessonsRes.json();
  return { collectionId, lessonId: lessons[0].id };
}

async function cleanupExisting(page: Page) {
  const res = await page.request.get(apiUrl('/api/collections'));
  const collections = await res.json();
  for (const c of collections) {
    if (c.title === TEST_TITLE) {
      await page.request.delete(apiUrl(`/api/collections/${c.id}`));
    }
  }
}

test.describe('Reader mark remaining words as known (#495)', () => {
  let collectionId: string;
  let lessonId: string;

  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await cleanupExisting(page);
    await page.request.post(apiUrl('/api/known-words'), {
      data: {
        language: 'af',
        updates: [
          { word: 'alpha', state: 'new' },
          { word: 'beta', state: 'level1' },
          { word: 'gamma', state: 'ignored' },
          { word: 'delta', state: 'new' },
        ],
      },
    });
    const created = await createLesson(page);
    collectionId = created.collectionId;
    lessonId = created.lessonId;
    await page.goto(`/read/${lessonId}`);
    await page.waitForLoadState('networkidle');
    await expect(page.getByTestId('reader-word').first()).toBeVisible({ timeout: 10000 });
  });

  test.afterEach(async ({ page }) => {
    if (collectionId) {
      await page.request.delete(apiUrl(`/api/collections/${collectionId}`));
    }
  });

  test('confirms before marking only remaining new words as known and disables control afterwards', async ({
    page,
  }) => {
    const button = page.getByTestId('mark-remaining-known-button');
    await expect(button).toBeEnabled();

    await button.click();
    const dialog = page.getByTestId('mark-remaining-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('2 remaining new words');

    await page.getByTestId('mark-remaining-cancel').click();
    await expect(dialog).toBeHidden();
    await expect(
      page.locator('[data-testid="reader-word"]', { hasText: /^Alpha$/ }),
    ).toHaveAttribute('data-word-state', 'new');

    await button.click();
    await page.getByTestId('mark-remaining-confirm').click();
    await expect(dialog).toBeHidden();

    await expect(
      page.locator('[data-testid="reader-word"]', { hasText: /^Alpha$/ }),
    ).toHaveAttribute('data-word-state', 'known');
    await expect(
      page.locator('[data-testid="reader-word"]', { hasText: /^delta$/ }),
    ).toHaveAttribute('data-word-state', 'known');
    await expect(
      page.locator('[data-testid="reader-word"]', { hasText: /^beta$/ }),
    ).toHaveAttribute('data-word-state', 'level1');
    await expect(
      page.locator('[data-testid="reader-word"]', { hasText: /^gamma$/ }),
    ).toHaveAttribute('data-word-state', 'ignored');
    await expect(button).toBeDisabled();

    await page.reload();
    await page.waitForLoadState('networkidle');
    await expect(button).toBeDisabled();
    await expect(
      page.locator('[data-testid="reader-word"]', { hasText: /^beta$/ }),
    ).toHaveAttribute('data-word-state', 'level1');
  });

  test('restores word states if bulk save fails', async ({ page }) => {
    await page.route('**/api/known-words', async (route) => {
      if (route.request().method() === 'POST') {
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Server error' }),
        });
        return;
      }
      await route.continue();
    });

    await page.getByTestId('mark-remaining-known-button').click();
    await page.getByTestId('mark-remaining-confirm').click();

    await expect(
      page.locator('[data-testid="reader-word"]', { hasText: /^Alpha$/ }),
    ).toHaveAttribute('data-word-state', 'new');
    await expect(page.getByTestId('mark-remaining-known-button')).toBeEnabled();
  });
});
