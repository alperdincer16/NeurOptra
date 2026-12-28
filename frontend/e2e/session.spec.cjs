/* eslint-disable @typescript-eslint/no-require-imports */
const { expect, test } = require('playwright/test');
const { createAccount, openCases, person, signIn } = require('./support.cjs');

test('an unused session is announced, can be kept, and ends with a way back', async ({ page, request }) => {
  const user = await createAccount(request, person('Mara Stein'));
  await page.clock.install();
  await openCases(page, user);
  await page.goto('/settings?section=preferences');
  await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible();

  // Two minutes before the idle limit of 30 minutes
  await page.clock.fastForward('27:30');
  await expect(page.getByRole('button', { name: 'Stay signed in' })).toHaveCount(0);
  await page.clock.fastForward('00:45');
  const warning = page.getByRole('dialog').filter({ hasText: 'Stay signed in' });
  await expect(warning).toBeVisible();
  await warning.getByRole('button', { name: 'Stay signed in' }).click();
  await expect(warning).toHaveCount(0);

  // Nobody answers this time.
  await page.clock.fastForward('28:30');
  await expect(warning).toBeVisible();
  await page.clock.fastForward('02:00');
  await expect(page.getByText('Your session has ended')).toBeVisible();
  await expect(page).toHaveURL(/\/login\?next=/);
  await page.getByLabel('Email').fill(user.email);
  await page.getByLabel('Password', { exact: true }).fill(user.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/settings\?section=preferences$/);
});

test('signing out in one tab signs out the others', async ({ context, page, request }) => {
  const user = await createAccount(request, person('Nils Okafor'));
  await openCases(page, user);
  const second = await context.newPage();
  await second.goto('/settings');
  await expect(second.getByRole('heading', { name: 'Settings' })).toBeVisible();
  await page.getByRole('button', { name: /^Account/ }).click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await expect(second).toHaveURL(/\/login/);
});

test('a link from outside can never lead to another website', async ({ page, request }) => {
  const user = await createAccount(request, person('Olga Brandt'));
  await signIn(page, user, { path: '/login?next=https://example.org/' });
  await expect(page).toHaveURL(/\/cases$/);
  for (const next of ['//example.org', '/\\example.org', 'javascript:alert(1)', '/.//example.org', '/%2e//example.org', '/x/..//example.org', '/./\\example.org']) {
    await page.goto(`/login?next=${encodeURIComponent(next)}`);
    await expect(page).toHaveURL(/\/cases$/);
  }
});
