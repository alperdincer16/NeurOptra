/* eslint-disable @typescript-eslint/no-require-imports */
const { mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { expect, test } = require('playwright/test');
const { createAccount, createCase, headCt, headNifti, openCases, person, run } = require('./support.cjs');

test('a case is created, found, changed, duplicated, archived and deleted', async ({ page, request }) => {
  const user = await createAccount(request, person('Finn Abel'));
  await openCases(page, user);
  const name = `Left parietal lesion ${run}`;
  const identifier = `STUDY-${run}`;
  await createCase(page, { name, identifier, region: 'Cranial', pathology: 'Meningioma' });
  await expect(page.getByRole('tab', { name: /Imaging/ })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByText('Drop imaging here')).toBeVisible();

  await page.getByRole('link', { name: 'Cases' }).first().click();
  await expect(page.getByRole('link', { name: new RegExp(name) }).first()).toBeVisible();
  await createCase(page, { name: `Lumbar stenosis ${run}`, region: 'Lumbar spine', pathology: 'Stenosis' });
  await page.getByRole('link', { name: 'Cases' }).first().click();

  // Search and filters live in the address, so a view can be reloaded and shared.
  await page.getByRole('searchbox').fill('parietal');
  await expect(page).toHaveURL(/q=parietal/);
  await expect(page.getByRole('link', { name: new RegExp(`Lumbar stenosis ${run}`) })).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('searchbox')).toHaveValue('parietal');
  await expect(page.getByRole('link', { name: new RegExp(name) }).first()).toBeVisible();
  await page.getByRole('searchbox').fill('nothing has this name');
  await expect(page.getByRole('button', { name: 'Clear search and filters' }).last()).toBeVisible();
  await page.getByRole('button', { name: 'Clear search and filters' }).last().click();
  await expect(page.getByRole('link', { name: new RegExp(`Lumbar stenosis ${run}`) }).first()).toBeVisible();

  // Details
  await page.getByRole('link', { name: new RegExp(name) }).first().click();
  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
  await page.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: 'Edit details' }).click();
  const edit = page.getByRole('dialog', { name: 'Edit case details' });
  await edit.getByLabel('Procedure').fill('Craniotomy');
  await edit.getByLabel('Tags').fill('teaching');
  await edit.getByLabel('Tags').press('Enter');
  await edit.getByRole('button', { name: 'Save details' }).click();
  await expect(page.getByRole('definition').filter({ hasText: 'Craniotomy' })).toBeVisible();
  await expect(page.getByRole('definition').filter({ hasText: 'teaching' })).toBeVisible();

  // A copy
  await page.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: 'Duplicate' }).click();
  await page.getByRole('dialog', { name: 'Duplicate case' }).getByRole('button', { name: 'Duplicate case' }).click();
  await page.getByRole('button', { name: 'Open the copy' }).click();
  await expect(page.getByRole('heading', { level: 1, name: `${name} (copy)` })).toBeVisible();

  // Archive and take it back
  await page.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: 'Archive' }).click();
  await expect(page.getByText('Case archived')).toBeVisible();
  await page.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: 'Move back to active' }).click();
  await expect(page.getByText('Case is active again')).toBeVisible();

  // Deleting for good needs the identifier.
  await page.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: 'Delete permanently' }).click();
  const remove = page.getByRole('dialog', { name: 'Delete this case permanently?' });
  const button = remove.getByRole('button', { name: 'Delete permanently' });
  await expect(button).toBeDisabled();
  await remove.getByRole('textbox').fill(identifier);
  await expect(button).toBeDisabled(); // the copy has another one
  await remove.getByRole('textbox').fill(`${identifier}-2`);
  const gone = page.url();
  await button.click();
  await expect(page).toHaveURL(/\/cases$/);
  await expect(page.getByRole('link', { name: /\(copy\)/ })).toHaveCount(0);
  await page.goto(gone);
  await expect(page.getByRole('heading', { name: 'This case is not available' })).toBeVisible();
});

test('images are uploaded, imported and segmented', async ({ page, request }) => {
  const user = await createAccount(request, person('Gwen Ito'));
  await openCases(page, user);
  await createCase(page, { name: `Glioma study ${run}`, region: 'Cranial' });

  await page.getByTestId('upload-files').setInputFiles([headNifti(), { name: 'damaged.nii', mimeType: 'application/octet-stream', buffer: Buffer.from('Not an image.') }]);
  await expect(page.getByRole('heading', { name: /^2 files/ })).toBeVisible();
  await expect(page.getByRole('switch', { name: 'Remove identifying header fields' })).toBeChecked();
  await page.getByRole('button', { name: 'Start upload' }).click();

  // The import says what became of every file.
  await expect(page.getByText('Imported 1 series')).toBeVisible({ timeout: 90_000 });
  await expect(page.getByText('1 file not imported')).toBeVisible();
  await expect(page.getByText('damaged.nii')).toBeVisible();
  await expect(page.getByText(/T1/).first()).toBeVisible();

  await page.getByRole('tab', { name: /Segmentation/ }).click();
  await expect(page.getByRole('heading', { name: 'Automatic segmentation' })).toBeVisible();
});

test('a folder of DICOM files is de-identified during the import', async ({ page, request }, testInfo) => {
  const user = await createAccount(request, person('Hugo Prat'));
  await openCases(page, user);
  await createCase(page, { name: `Head CT ${run}`, region: 'Cranial' });
  const folder = join(testInfo.outputDir, 'examination');
  mkdirSync(folder, { recursive: true });
  for (const { name, buffer } of headCt()) writeFileSync(join(folder, name), buffer);

  await page.getByTestId('upload-folder').setInputFiles(folder);
  await expect(page.getByRole('heading', { name: /^24 files/ })).toBeVisible();
  await page.getByRole('button', { name: 'Start upload' }).click();
  await expect(page.getByText('Imported 1 series')).toBeVisible({ timeout: 90_000 });
  await expect(page.getByText('Head thin bone').first()).toBeVisible();

  // The original that can be downloaded again names nobody.
  const id = new URL(page.url()).pathname.split('/')[2];
  const [series] = await (await page.request.get(`/api/cases/${id}/series`)).json();
  expect(series.modality).toBe('CT');
  const original = await (await page.request.get(`/api/series/${series.id}/download?format=original`)).body();
  expect(original.includes(Buffer.from('DOE^JANE'))).toBe(false);
  expect(original.includes(Buffer.from('MRN-0815'))).toBe(false);
});
