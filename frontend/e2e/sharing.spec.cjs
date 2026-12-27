/* eslint-disable @typescript-eslint/no-require-imports */
const { expect, test } = require('playwright/test');
const { createAccount, createCase, openCases, person, run } = require('./support.cjs');

test('a case is shared, discussed, and the access is changed and ended', async ({ page, request, browser }) => {
  const owner = await createAccount(request, person('Iris Kwon'));
  const colleague = await createAccount(request, person('Jonas Reed'));
  await openCases(page, owner);
  const name = `Skull base meningioma ${run}`;
  const address = await createCase(page, { name, region: 'Cranial' });

  await page.getByRole('tab', { name: 'Sharing' }).click();
  await expect(page.getByText('Only you can open this case')).toBeVisible();
  await page.getByLabel('Email').fill(`nobody.${run}@hospital.example`);
  await page.getByRole('button', { name: 'Share case' }).click();
  await expect(page.getByText(/Nobody with this address/)).toBeVisible();
  await page.getByLabel('Email').fill(colleague.email);
  await page.getByRole('button', { name: 'Share case' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Case shared' })).toBeVisible();
  await expect(page.getByText(colleague.email)).toBeVisible();

  // The colleague sees the case at once and can read, but not change it.
  const elsewhere = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const other = await elsewhere.newPage();
  await openCases(other, colleague);
  await other.getByRole('link', { name: new RegExp(name) }).first().click();
  await expect(other.getByRole('heading', { level: 1, name })).toBeVisible();
  await expect(other.getByRole('button', { name: 'Edit', exact: true })).toHaveCount(0);
  await expect(other.getByText('The owner has not added images to this case.')).toBeVisible();
  await expect(other.getByRole('tab', { name: 'Activity' })).toHaveCount(0);
  await other.getByRole('tab', { name: /Comments/ }).click();
  await other.getByLabel('Add a comment').fill('Is the sinus patent?');
  await other.getByRole('button', { name: 'Add comment' }).click();
  await expect(other.getByRole('listitem').filter({ hasText: 'Is the sinus patent?' })).toBeVisible();

  // The owner answers and settles it.
  await page.getByRole('tab', { name: /Comments/ }).click();
  const comment = page.getByRole('listitem').filter({ hasText: 'Is the sinus patent?' });
  await expect(comment).toBeVisible();
  await comment.getByRole('button', { name: 'Resolve' }).click();
  await expect(page.getByText('No open comments')).toBeVisible();

  // More rights take effect with the next page the colleague opens.
  await page.getByRole('tab', { name: 'Sharing' }).click();
  await page.getByRole('combobox', { name: `Permission of ${colleague.name}` }).click();
  await page.getByRole('option', { name: /Can edit/ }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Access changed' })).toBeVisible();
  await other.goto(address);
  await expect(other.getByRole('button', { name: 'Edit', exact: true })).toBeVisible();
  await expect(other.getByText('Drop imaging here')).toBeVisible();

  // Everything is on record for the owner.
  await page.getByRole('tab', { name: 'Activity' }).click();
  const trail = page.getByRole('table');
  await expect(trail.getByRole('row').filter({ hasText: 'Case shared' })).toContainText(colleague.name);
  await expect(trail.getByRole('row').filter({ hasText: 'Case opened' }).filter({ hasText: colleague.name })).toHaveCount(1);
  await expect(trail.getByRole('row').filter({ hasText: 'Comment added' })).toHaveCount(1);

  await page.getByRole('tab', { name: 'Sharing' }).click();
  await page.getByRole('button', { name: 'Remove' }).click();
  await page.getByRole('dialog', { name: 'Remove access?' }).getByRole('button', { name: 'Remove access' }).click();
  await expect(page.getByText('Only you can open this case')).toBeVisible();
  await other.goto(address);
  await expect(other.getByRole('heading', { name: 'This case is not available' })).toBeVisible();
  await elsewhere.close();
});

test('somebody who was given access can leave the case', async ({ page, request, browser }) => {
  const owner = await createAccount(request, person('Kira Holm'));
  const colleague = await createAccount(request, person('Luis Vega'));
  await openCases(page, owner);
  const name = `Second opinion ${run}`;
  await createCase(page, { name });
  await page.getByRole('tab', { name: 'Sharing' }).click();
  await page.getByLabel('Email').fill(colleague.email);
  await page.getByRole('button', { name: 'Share case' }).click();
  await expect(page.getByText(colleague.email)).toBeVisible();

  const elsewhere = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const other = await elsewhere.newPage();
  await openCases(other, colleague);
  await other.getByRole('link', { name: new RegExp(name) }).first().click();
  await other.getByRole('tab', { name: 'Sharing' }).click();
  await other.getByRole('button', { name: 'Leave case' }).click();
  await other.getByRole('dialog', { name: 'Leave this case?' }).getByRole('button', { name: 'Leave case' }).click();
  await expect(other).toHaveURL(/\/cases$/);
  await expect(other.getByRole('link', { name: new RegExp(name) })).toHaveCount(0);
  await elsewhere.close();
});
