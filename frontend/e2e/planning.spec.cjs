/* eslint-disable @typescript-eslint/no-require-imports */
const { expect, test } = require('playwright/test');
const { boxSurface, createAccount, createCaseWithImages, downloadFrom, drawBall, finished, openCases, paintBall, person, planData, run } = require('./support.cjs');

const isZip = (content) => content.subarray(0, 2).toString('latin1') === 'PK';

test('segmentations are reviewed, restored, exported and deleted', async ({ page, request }) => {
  const user = await createAccount(request, person('Nora Lind'));
  await openCases(page, user);
  const { address, series, call } = await createCaseWithImages(page, { name: `Segmentation ${run}`, region: 'Cranial' });
  const tumor = await drawBall(call, address, series, { name: 'Lesion', structure: 'tumor', center: [20, 34, 34], radius: 5 });
  await drawBall(call, address, series, { name: 'Ventricle', structure: 'ventricles', center: [28, 28, 28], radius: 4 });
  await paintBall(call, series, tumor, { center: [20, 34, 34], radius: 7, note: 'Margin added' });
  await page.goto(`${address}?tab=segmentation`);
  const row = page.getByRole('listitem').filter({ has: page.getByRole('button', { name: 'Lesion', exact: true }) });

  await expect(page.getByText('2 segmentations not reviewed yet.')).toBeVisible();
  await row.getByRole('button', { name: 'Approve Lesion' }).click();
  await expect(row.getByText('Approved')).toBeVisible();
  await expect(page.getByText('1 segmentation not reviewed yet.')).toBeVisible();

  // An earlier version comes back as a new one, and a changed mask is no longer approved.
  await row.getByRole('button', { name: 'Lesion', exact: true }).click();
  await expect(row.getByText(/Margin added/)).toBeVisible();
  await row.getByRole('listitem').filter({ hasText: 'Drawn by hand' }).getByRole('button', { name: 'Restore' }).click();
  await expect(page.getByText('Version 2 restored')).toBeVisible();
  await expect(row.getByText(/version 4/)).toBeVisible();
  await expect(row.getByText('Unreviewed')).toBeVisible();

  // A model is built from it, and says so when the mask changes afterwards.
  await row.getByRole('button', { name: 'Actions for Lesion' }).click();
  await page.getByRole('menuitem', { name: 'Build 3D model' }).click();
  await expect(page.getByRole('tab', { name: /Models 1/ })).toBeVisible({ timeout: 60_000 });
  const [segmentation] = (await call('GET', `${address}/segmentations`)).filter((entry) => entry.id === tumor.id);
  await paintBall(call, series, segmentation, { center: [20, 34, 34], radius: 6, note: 'Smaller' });
  await page.reload();
  await expect(row.getByText('Model outdated')).toBeVisible();
  await row.getByRole('button', { name: 'Lesion', exact: true }).click();
  await row.getByRole('button', { name: 'Rebuild 3D model' }).click();
  await expect(row.getByText('Model outdated')).toHaveCount(0, { timeout: 60_000 });

  // Every format
  const exportAll = async (format, combined) => {
    await page.getByRole('button', { name: 'Export all' }).click();
    const dialog = page.getByRole('dialog', { name: 'Export 2 segmentations' });
    await dialog.getByLabel('Format').click();
    await page.getByRole('option', { name: format }).click();
    if (combined) await dialog.getByRole('switch', { name: 'One file with all structures' }).click();
    const file = await downloadFrom(page, () => dialog.getByRole('button', { name: 'Export', exact: true }).click());
    await expect(dialog).toHaveCount(0);
    return file;
  };
  const separate = await exportAll(/^NIfTI/, false);
  expect(isZip(separate.content)).toBe(true);
  expect(separate.name).toMatch(/\.zip$/);
  const nrrd = await exportAll(/^NRRD/, true);
  expect(nrrd.content.toString('latin1')).toContain('Lesion');

  await row.getByRole('button', { name: 'Actions for Lesion' }).click();
  await page.getByRole('menuitem', { name: 'Rename' }).click();
  await page.getByRole('dialog', { name: 'Rename segmentation' }).getByRole('textbox').fill('Frontal lesion');
  await page.getByRole('dialog', { name: 'Rename segmentation' }).getByRole('button', { name: /Save|Rename/ }).click();
  await expect(page.getByRole('button', { name: 'Frontal lesion', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Actions for Frontal lesion' }).click();
  await page.getByRole('menuitem', { name: 'Delete segmentation' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete segmentation' }).click();
  await expect(page.getByRole('button', { name: 'Frontal lesion', exact: true })).toHaveCount(0);
  await expect(page.getByRole('tab', { name: /Models 1/ })).toBeVisible(); // its model stays

  // A series with segmentations is only deleted together with them, and the last one not before the models that lie by it.
  const deleteSeries = async () => {
    await page.getByRole('tab', { name: /Imaging/ }).click();
    await page.getByRole('button', { name: /^Actions for T1/ }).click();
    await page.getByRole('menuitem', { name: 'Delete series' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Delete with segmentations' }).click();
  };
  await deleteSeries();
  await expect(page.getByText(/^Models, tracts or plans of this case are positioned relative to this series/)).toBeVisible();
  await page.getByRole('tab', { name: /Models 1/ }).click();
  await page.getByRole('button', { name: /^Actions for/ }).click();
  await page.getByRole('menuitem', { name: 'Delete model' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete model' }).click();
  await expect(page.getByRole('tab', { name: /Models 0/ })).toBeVisible();
  await deleteSeries();
  await expect(page.getByText('Drop imaging here')).toBeVisible();
  await expect(page.getByRole('tab', { name: /Segmentation 0/ })).toBeVisible();
});

test('edits of a mask that somebody else has changed meanwhile become a new segmentation', async ({ page, request }) => {
  const user = await createAccount(request, person('Ada Winther'));
  await openCases(page, user);
  const { address, series, call } = await createCaseWithImages(page, { name: `Two editors ${run}`, region: 'Cranial' });
  const lesion = await drawBall(call, address, series, { name: 'Lesion', structure: 'tumor', center: [28, 28, 28], radius: 5 });
  await page.goto(`${address}/workstation`);
  await page.getByRole('radio', { name: 'Segment', exact: true }).click();
  const row = page.getByRole('button', { name: 'Hide Lesion', exact: true }).last().locator('xpath=..');
  await row.getByText('Lesion', { exact: true }).click();
  await page.getByRole('toolbar', { name: 'Tools' }).getByRole('button', { name: 'Brush', exact: true }).click();
  await expect(row).toContainText(/mL/);

  // Stored elsewhere while this window still shows the version before.
  const other = await paintBall(call, series, lesion, { center: [28, 28, 28], radius: 8, note: 'Margin added' });
  const view = await page.getByRole('region', { name: 'Axial view' }).boundingBox();
  const shown = await row.innerText();
  await expect(async () => {
    await page.mouse.move(view.x + view.width * 0.3, view.y + view.height * 0.4);
    await page.mouse.down();
    await page.mouse.move(view.x + view.width * 0.4, view.y + view.height * 0.45, { steps: 6 });
    await page.mouse.up();
    await expect(row).not.toHaveText(shown, { timeout: 5000 }); // not before the mask has arrived
  }).toPass({ timeout: 60_000 });
  await expect(page.getByText('Your edits are not stored')).toBeVisible({ timeout: 60_000 });
  await page.getByRole('button', { name: 'Keep as new segmentation' }).click();
  await expect(page.getByText(/^Your version is stored as/)).toBeVisible({ timeout: 60_000 });

  const stored = await call('GET', `${address}/segmentations`);
  expect(stored).toHaveLength(2);
  const first = stored.find((entry) => entry.id === lesion.id);
  const kept = stored.find((entry) => entry.id !== lesion.id);
  expect([first.version, first.volume_ml]).toEqual([other.version, other.volume_ml]);
  expect(kept.volume_ml).toBeGreaterThan(lesion.volume_ml);
  expect(kept.volume_ml).toBeLessThan(other.volume_ml);
  expect(kept.structure).toBe('tumor');
});

test('a corrected model keeps its original, and both can be exported', async ({ page, request }) => {
  const user = await createAccount(request, person('Omar Reyes'));
  await openCases(page, user);
  const { address, series, call } = await createCaseWithImages(page, { name: `Models ${run}`, region: 'Cranial' });
  const segmentation = await drawBall(call, address, series, { name: 'Skull', structure: 'skull', center: [28, 28, 28], radius: 8 });
  const job = await finished(call, await call('POST', `/segmentations/${segmentation.id}/mesh`, { data: {} }));
  const [mesh] = await call('GET', `${address}/meshes`);
  expect(job.result.mesh_id).toBe(mesh.id);
  await call('POST', `/meshes/${mesh.id}/versions`, {
    multipart: {
      meta: JSON.stringify({ kind: 'edited', label: 'Cut to a block', parent_version_id: mesh.current_version.id }),
      geometry: { name: 'geometry.npmg', mimeType: 'application/octet-stream', buffer: boxSurface([-20, -20, -20], [20, 20, 20]) },
    },
  });
  await page.goto(`${address}?tab=models`);
  const row = page.getByRole('listitem').filter({ has: page.getByRole('button', { name: 'Skull', exact: true }) });
  await expect(row.getByText('64.0 mL').first()).toBeVisible(); // a cube of 4 cm, computed by the server

  await page.getByRole('button', { name: 'Export all' }).click();
  const dialog = page.getByRole('dialog', { name: 'Export Skull' });
  const stl = await downloadFrom(page, () => dialog.getByRole('button', { name: 'Export', exact: true }).click());
  expect(stl.name).toMatch(/\.stl$/);
  expect(stl.content.subarray(0, 80).toString('latin1')).toContain('SPACE=RAS');
  expect(stl.content.readUInt32LE(80)).toBe(12); // triangles of the box
  await expect(dialog).toHaveCount(0);
  await page.getByRole('button', { name: 'Export all' }).click();
  await dialog.getByLabel('Format').click();
  await page.getByRole('option', { name: /^GLB/ }).click();
  await dialog.getByText('Original reconstruction').click();
  const glb = await downloadFrom(page, () => dialog.getByRole('button', { name: 'Export', exact: true }).click());
  expect(glb.content.subarray(0, 4).toString('latin1')).toBe('glTF');
  expect(glb.content.length).toBeGreaterThan(stl.content.length);

  await row.getByRole('button', { name: 'Skull', exact: true }).click();
  await expect(row.getByText(/Cut to a block/)).toBeVisible();
  await row.getByRole('button', { name: 'Restore' }).click();
  await expect(page.getByText('Original restored')).toBeVisible();
  await expect(row.getByText(/Cut to a block/)).toBeVisible(); // the correction is kept as a version

  await row.getByRole('button', { name: 'Actions for Skull' }).click();
  await page.getByRole('menuitem', { name: 'Delete model' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete model' }).click();
  await expect(page.getByText('No models yet')).toBeVisible();
});

test('plans are branched, preferred, restored, exported and deleted', async ({ page, request }) => {
  const user = await createAccount(request, person('Petra Voss'));
  await openCases(page, user);
  const { address, call } = await createCaseWithImages(page, { name: `Plans ${run}`, region: 'Cranial' });
  const stages = [
    { name: 'Initial anatomy', kind: 'initial', measurements: [{ type: 'distance', label: 'Largest diameter', value: 34, unit: 'mm', basis: 'original' }] },
    { name: 'Craniotomy', kind: 'craniotomy', measurements: [{ type: 'surface_area', label: 'Opening', value: 21.5, unit: 'cm²', basis: 'simulated' }] },
  ];
  const plan = await call('POST', `${address}/plans`, { data: { name: 'Pterional', approach: 'Left pterional', data: planData([], stages.slice(0, 1)) } });
  await call('PUT', `/plans/${plan.id}`, { data: { revision: plan.revision, data: planData([], stages) } });
  await page.goto(`${address}?tab=plans`);

  const actions = async (name, item) => {
    await page.getByRole('button', { name: `Actions for ${name}`, exact: true }).click();
    await page.getByRole('menuitem', { name: item }).click();
  };
  const row = (name) => page.getByRole('listitem').filter({ has: page.getByRole('link', { name, exact: true }) });
  await expect(row('Pterional').getByText('2 steps')).toBeVisible();
  await expect(row('Pterional').getByRole('link', { name: 'Open' })).toHaveAttribute('href', `${address}/workstation?plan=${plan.id}`);

  await actions('Pterional', 'Mark as preferred');
  await expect(row('Pterional').getByText('Preferred')).toBeVisible();

  await actions('Pterional', 'Branch');
  const branch = page.getByRole('dialog', { name: 'Branch this plan' });
  await branch.getByRole('textbox').fill('Supraorbital');
  await branch.getByRole('button', { name: 'Create branch' }).click();
  await expect(row('Supraorbital').getByText('branch', { exact: true })).toBeVisible();

  await actions('Supraorbital', 'Edit name and description');
  const edit = page.getByRole('dialog', { name: 'Edit plan' });
  await edit.getByLabel('Approach').fill('Eyebrow incision');
  await edit.getByRole('button', { name: 'Save plan' }).click();
  await expect(row('Supraorbital').getByText('Eyebrow incision')).toBeVisible();

  const table = await downloadFrom(page, () => actions('Pterional', 'Measurements (CSV)'));
  const text = table.content.toString('utf8');
  expect(text).toMatch(/Largest diameter.*original/i);
  expect(text).toMatch(/Opening.*simulated/i);

  // A comment from the workstation leads back to its plan, and the workstation opens the comment there.
  const question = await call('POST', `${address}/comments`, { data: { body: 'Could the opening be smaller?', anchor: { plan_id: plan.id, stage_id: 's2' } } });
  await page.goto(`${address}?tab=comments`);
  const comment = page.getByRole('listitem').filter({ hasText: 'Could the opening be smaller?' });
  await expect(comment.getByRole('link', { name: 'In the plan “Pterional”, open in the workstation' })).toHaveAttribute('href', `${address}/workstation?plan=${plan.id}&comment=${question.id}`);
  await page.getByRole('tab', { name: 'Plans' }).click();

  // The first save had one step. Restoring it makes another version.
  await actions('Pterional', 'Earlier versions');
  const versions = page.getByRole('dialog', { name: 'Earlier versions' });
  await versions.getByRole('listitem').filter({ hasText: '1 step' }).getByRole('button', { name: 'Restore' }).click();
  await expect(page.getByText('Version 1 restored')).toBeVisible();
  await expect(row('Pterional').getByText('1 step,')).toBeVisible();

  await actions('Pterional', 'Delete plan');
  await page.getByRole('dialog').getByRole('button', { name: 'Delete plan' }).click();
  await expect(row('Pterional')).toHaveCount(0);
  await expect(row('Supraorbital')).toBeVisible(); // a branch is a plan of its own
  await page.getByRole('tab', { name: 'Comments' }).click();
  await expect(comment.getByText('About a plan that was deleted')).toBeVisible();

  // The owner can follow all of this.
  await page.getByRole('tab', { name: 'Activity' }).click();
  await expect(page.getByRole('row').filter({ hasText: 'Plan branched' })).toContainText('Supraorbital');
  await expect(page.getByRole('row').filter({ hasText: 'Measurements exported' })).toBeVisible();
});
