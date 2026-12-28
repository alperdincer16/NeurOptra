/* eslint-disable @typescript-eslint/no-require-imports */
const { expect, test } = require('playwright/test');
const { createAccount, createCase, ctFolder, meanOf, openCases, pairFolders, person, run } = require('./support.cjs');

const PARTS = '**/api/uploads/*/files/*/chunks/*';

/** Holds back every part of an upload for a moment, so that there is time to interfere. */
async function slowDown(page, delay = 250) {
  const sent = [];
  await page.route(PARTS, async (route) => {
    sent.push(new URL(route.request().url()).pathname);
    await new Promise((resolve) => { setTimeout(resolve, delay); });
    await route.continue().catch(() => undefined); // the page may have given it up meanwhile
  });
  return sent;
}

test('an upload can be paused, survives a lost connection, and ends complete', async ({ context, page, request }, testInfo) => {
  const user = await createAccount(request, person('Rosa Klein'));
  await openCases(page, user);
  await createCase(page, { name: `Paused upload ${run}`, region: 'Cranial' });
  await slowDown(page);
  await page.getByTestId('upload-folder').setInputFiles(ctFolder(testInfo.outputDir));
  await page.getByRole('button', { name: 'Start upload' }).click();

  await page.getByRole('button', { name: 'Pause' }).click();
  await expect(page.getByRole('heading', { name: 'Upload paused' })).toBeVisible();
  await expect(page.getByRole('link', { name: /^Upload paused/ })).toBeVisible(); // in the header, on every page
  const arrived = page.getByText(/files? complete/);
  const before = await arrived.textContent();
  await page.waitForTimeout(1500);
  expect(await arrived.textContent()).toBe(before);

  await page.getByRole('button', { name: 'Resume' }).click();
  await expect(page.getByRole('heading', { name: 'Uploading 24 files' })).toBeVisible();
  await context.setOffline(true);
  await expect(page.getByRole('heading', { name: 'Connection lost' })).toBeVisible();
  await expect(page.getByText(/Nothing that has arrived is sent twice/)).toBeVisible();
  await context.setOffline(false);
  await expect(page.getByText('Imported 1 series')).toBeVisible({ timeout: 90_000 });
  await expect(page.getByText(/not imported/i)).toHaveCount(0);
});

test('after a reload the same files continue an upload where it stopped', async ({ page, request }, testInfo) => {
  const user = await createAccount(request, person('Samir Haddad'));
  await openCases(page, user);
  await createCase(page, { name: `Interrupted upload ${run}`, region: 'Cranial' });
  const first = await slowDown(page, 400);
  const folder = ctFolder(testInfo.outputDir);
  await page.getByTestId('upload-folder').setInputFiles(folder);
  await page.getByRole('button', { name: 'Start upload' }).click();
  await expect(page.getByText(/^([4-9]|1\d) files complete/)).toBeVisible();
  page.once('dialog', (dialog) => dialog.accept()); // the browser asks before it drops an upload
  await page.reload();

  await expect(page.getByRole('heading', { name: 'An upload was interrupted' })).toBeVisible();
  await page.unroute(PARTS);
  const second = [];
  page.on('request', (sent) => { if (/\/chunks\//.test(sent.url())) second.push(new URL(sent.url()).pathname); });
  await page.getByTestId('upload-folder').first().setInputFiles(folder); // the one of the interrupted upload
  await expect(page.getByText('Imported 1 series')).toBeVisible({ timeout: 90_000 });
  expect(second.length).toBeLessThan(24); // what had arrived was not sent again
  expect(new Set([...first, ...second]).size).toBe(24);

  // Nothing about the files stays behind in the browser.
  expect(await page.evaluate(() => JSON.stringify({ ...localStorage }))).not.toMatch(/IM0|examination|upload/);
});

test('scans whose files have the same names are not mixed up', async ({ page, request }, testInfo) => {
  const user = await createAccount(request, person('Tilda Noor'));
  await openCases(page, user);
  const address = await createCase(page, { name: `Two scans ${run}`, region: 'Cranial' });
  await page.getByTestId('upload-folder').setInputFiles(pairFolders(testInfo.outputDir));
  await page.getByRole('button', { name: 'Start upload' }).click();
  await expect(page.getByText('Imported 2 series')).toBeVisible({ timeout: 90_000 });
  // The folder tells which of the three files of this name was left without its partner.
  await expect(page.getByRole('listitem').filter({ hasText: 'needs the .img file' })).toHaveText(/^third\/T1\.hdr/);

  const series = await (await page.request.get(`/api${address}/series`)).json();
  expect(series.map((entry) => entry.spacing[0]).sort()).toEqual([1, 2]);
  for (const { id, spacing } of series) {
    const file = await (await page.request.get(`/api/series/${id}/download?format=nifti`)).body();
    expect(meanOf(file), `the voxels of ${spacing[0]} mm`).toBeCloseTo(spacing[0] * 100, 0);
  }
});
