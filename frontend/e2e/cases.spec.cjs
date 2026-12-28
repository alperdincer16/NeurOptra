/* eslint-disable @typescript-eslint/no-require-imports */
const { expect, test } = require('playwright/test');
const { createAccount, createCase, ctFolder, downloadFrom, headNifti, openCases, person, run } = require('./support.cjs');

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

  await page.getByTestId('upload-files').setInputFiles([
    headNifti(),
    { name: 'damaged.nii', mimeType: 'application/octet-stream', buffer: Buffer.from('Not an image.') },
    { name: 'photo.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex') },
  ]);
  await expect(page.getByRole('heading', { name: /^3 files/ })).toBeVisible();
  await expect(page.getByRole('switch', { name: 'Remove identifying header fields' })).toBeChecked();
  await page.getByRole('button', { name: 'Start upload' }).click();

  // The import says what became of every file, and keeps what may be missed apart from the rest.
  await expect(page.getByText('Imported 1 series')).toBeVisible({ timeout: 90_000 });
  const files = (title) => page.getByRole('heading', { name: title, exact: true }).locator('xpath=following-sibling::ul[1]').getByRole('listitem');
  await expect(files('Not imported')).toHaveText([/^damaged\.nii/]);
  await expect(files('Left out, not needed for planning')).toHaveText([/^photo\.jpg.*Pictures are not medical images/]);
  await expect(page.getByText(/T1/).first()).toBeVisible();

  await page.getByRole('tab', { name: /Segmentation/ }).click();
  await expect(page.getByRole('heading', { name: 'Automatic segmentation' })).toBeVisible();
});

test('a folder of DICOM files is de-identified during the import', async ({ page, request }, testInfo) => {
  const user = await createAccount(request, person('Hugo Prat'));
  await openCases(page, user);
  await createCase(page, { name: `Head CT ${run}`, region: 'Cranial' });
  await page.getByTestId('upload-folder').setInputFiles(ctFolder(testInfo.outputDir));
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

test('series are corrected, registered, downloaded and deleted', async ({ page, request }, testInfo) => {
  const user = await createAccount(request, person('Ines Moor'));
  await openCases(page, user);
  await createCase(page, { name: `Two examinations ${run}`, region: 'Cranial' });
  await page.getByTestId('upload-files').setInputFiles([headNifti()]);
  await page.getByTestId('upload-folder').setInputFiles(ctFolder(testInfo.outputDir));
  await expect(page.getByRole('heading', { name: /^25 files/ })).toBeVisible();
  await page.getByRole('button', { name: 'Start upload' }).click();
  await expect(page.getByText('Imported 2 series')).toBeVisible({ timeout: 90_000 });

  const row = (name) => page.getByRole('listitem').filter({ has: page.getByRole('button', { name, exact: true }) });
  await expect(row('T1').getByText('Reference', { exact: true })).toBeVisible();

  // A NIfTI file does not say which examination it comes from, so nobody knows whether the CT fits to it.
  await page.getByRole('button', { name: 'Check whether it is aligned with the reference series.' }).click();
  await row('CT').getByRole('button', { name: 'Register this series' }).click();
  await page.getByRole('dialog', { name: 'Register two series' }).getByRole('button', { name: 'Start registration' }).click();
  await expect(page.getByText('Waiting for your decision')).toBeVisible({ timeout: 90_000 });
  await page.getByRole('button', { name: 'Accept' }).click();
  await expect(page.getByText('Registration accepted')).toBeVisible();
  await expect(row('CT').getByText(/aligned with the reference series/)).toHaveCount(0);
  await page.getByRole('button', { name: 'Reject' }).click();
  await expect(page.getByText('Registration rejected')).toBeVisible();
  await expect(row('CT').getByText(/aligned with the reference series/)).toBeVisible();

  // The sequence was guessed from the image; a person knows better.
  await row('T1').getByRole('button', { name: 'The sequence is a guess. Check it.' }).click();
  await row('T1').getByLabel('Sequence').click();
  await page.getByRole('option', { name: 'T1 with contrast' }).click();
  await expect(page.getByText('Sequence corrected')).toBeVisible();
  const corrected = row('T1 with contrast');
  await expect(corrected.getByText('Set by hand.')).toBeVisible();

  const actions = async (name, item) => {
    await page.getByRole('button', { name: new RegExp(`^Actions for ${name}`) }).click();
    await page.getByRole('menuitem', { name: item }).click();
  };
  const volume = await downloadFrom(page, () => actions('CT', 'NIfTI volume'));
  expect(volume.name).toMatch(/\.nii\.gz$/);
  const original = await downloadFrom(page, () => actions('CT', 'Original files (ZIP)'));
  expect(original.content.subarray(0, 2).toString('latin1')).toBe('PK');

  await actions('CT', 'Use as reference');
  await expect(page.getByText('Reference series changed')).toBeVisible();
  await expect(row('CT').getByText('Reference', { exact: true })).toBeVisible();
  await actions('T1 with contrast', 'Delete series');
  await page.getByRole('dialog', { name: 'Delete this series?' }).getByRole('button', { name: 'Delete series' }).click();
  await expect(page.getByText('Series deleted')).toBeVisible();
  await expect(corrected).toHaveCount(0);
  await expect(page.getByRole('tab', { name: 'Imaging 1' })).toBeVisible();
});
