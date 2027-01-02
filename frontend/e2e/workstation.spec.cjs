/* eslint-disable @typescript-eslint/no-require-imports */
const { expect, test } = require('playwright/test');
const { createAccount, downloadFrom, openCases, person } = require('./support.cjs');

/**
 * One planning session on the cranial sample case, from the first look at the images to the exported plan.
 * The tests build on each other. The 3D view is drawn without a graphics card here, so places are clicked at a
 * share of the size of a view, and what counts are the numbers on the page and on the server, not pictures.
 */
test.describe('a planning session', () => {
  test.describe.configure({ mode: 'serial', timeout: 600_000 });
  let page;
  let address;

  const pane = (name) => page.getByRole('region', { name: `${name} view` });
  const chooseMode = (name) => page.getByRole('radio', { name, exact: true }).click();
  const chooseTool = (name) => page.getByRole('toolbar', { name: 'Tools' }).getByRole('button', { name, exact: true }).click();
  const steps = () => page.getByRole('list', { name: 'Steps of the plan' }).getByRole('button', { name: /^Step \d/ });
  /** The place at a share of the width and the height of a view. */
  const placeIn = async (name, x, y) => {
    const box = await pane(name).boundingBox();
    return [box.x + box.width * x, box.y + box.height * y];
  };
  const clickIn = async (name, x, y) => page.mouse.click(...(await placeIn(name, x, y)));
  /** The crosshair in millimeters: to the left, to the front and upward are positive. The sliders move by whole slices; their texts say where it is. */
  const crosshair = () => Promise.all(['Sagittal', 'Coronal', 'Axial'].map(async (name) => Number(await page.getByRole('slider', { name: `${name} slice position in millimeters` }).getAttribute('aria-valuetext'))));
  /** Everything drawn so far is stored. */
  const saved = () => expect(page.getByRole('banner').getByRole('button', { name: 'Saved', exact: true })).toBeVisible({ timeout: 120_000 });
  const stored = async (path) => (await page.request.get(`/api${path}`)).json();
  const structure = async (name) => (await stored(`${address}/meshes`)).find((mesh) => mesh.name === name);
  const everythingLoaded = async () => {
    await expect(page.getByRole('button', { name: 'Hide Skull', exact: true })).toBeVisible({ timeout: 120_000 });
    await expect(page.getByLabel('Loading')).toHaveCount(0, { timeout: 120_000 });
  };
  const openWorkstation = async () => {
    await page.goto(`${address}/workstation`);
    await everythingLoaded();
  };
  /** The table of distances from a surface: name of the structure and what the table says. */
  const distancesFrom = async (name) => {
    const rows = page.locator('div').filter({ has: page.getByText(`From ${name}`, { exact: true }) }).last().getByRole('row');
    await expect(rows.first()).toBeVisible({ timeout: 120_000 });
    return Object.fromEntries(await rows.evaluateAll((all) => all.map((row) => [row.cells[0].querySelector('button').textContent, row.cells[1].textContent])));
  };

  test.beforeAll(async ({ browser, request }) => {
    test.setTimeout(600_000); // the sample case is built first; the limit of the tests does not hold here
    const user = await createAccount(request, person('Ines Calder'));
    page = await browser.newPage();
    page.setDefaultTimeout(60_000);
    await openCases(page, user);
    await page.getByRole('button', { name: 'Open the cranial sample case' }).click();
    await expect(page).toHaveURL(/\/cases\/[0-9a-f]+$/);
    address = new URL(page.url()).pathname;
    await expect(page.getByText('The sample case is ready')).toBeVisible({ timeout: 480_000 });
    await openWorkstation();
  });
  test.afterAll(() => page.close());

  test('a screen reader finds the case, the views, the panels and the tools', async () => {
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(/glioma/);
    await expect(page.getByRole('main', { name: 'Views' }).getByLabel('Axial view')).toBeVisible();
    for (const panel of ['Anatomy panel', 'Properties panel', 'Timeline']) await expect(page.getByRole('complementary', { name: panel })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Tools of this mode' }).getByRole('toolbar', { name: 'Tools' })).toBeVisible();
  });

  test('no tool lies outside of its row in a smaller window', async () => {
    const before = page.viewportSize();
    const row = page.getByRole('toolbar', { name: 'Tools' });
    for (const width of [1280, 1024]) {
      await page.setViewportSize({ width, height: 800 });
      for (const mode of ['Segment', 'Edit model', 'Surgery', 'Review']) {
        await chooseMode(mode);
        await expect.poll(() => row.evaluate((bar) => bar.scrollWidth - bar.clientWidth), { message: `${mode} at ${width} px` }).toBeLessThanOrEqual(0);
      }
    }
    await page.setViewportSize(before);
  });

  test('a point chosen in one view is shown in all, and distances are true to size', async () => {
    await clickIn('Axial', 0.45, 0.4);
    const first = await crosshair();
    await clickIn('Axial', 0.6, 0.55);
    const second = await crosshair();
    expect(second[2]).toBe(first[2]); // the same axial slice
    const apart = Math.hypot(second[0] - first[0], second[1] - first[1]);
    expect(apart).toBeGreaterThan(20);

    await clickIn('Coronal', 0.5, 0.4);
    const third = await crosshair();
    expect(third[1]).toBe(second[1]);
    expect(third[2]).not.toBe(second[2]);

    // A point on a surface moves all three slices.
    await clickIn('3D', 0.5, 0.45);
    await expect.poll(crosshair).not.toEqual(third);
    const fourth = await crosshair();
    expect(fourth.filter((value, axis) => value === third[axis])).toHaveLength(0);

    await chooseTool('Distance');
    await clickIn('Axial', 0.45, 0.4);
    await clickIn('Axial', 0.6, 0.55);
    await saved();
    const [plan] = await stored(`${address}/plans`);
    const [distance] = (await stored(`/plans/${plan.id}`)).data.stages[0].measurements;
    expect(distance.value).toBeCloseTo(apart, -0.3); // the positions of the crosshair are rounded to 0.1 mm
    expect(distance.value).toBeCloseTo(Math.hypot(...distance.points[0].map((value, axis) => value - distance.points[1][axis])), 3);
    await expect(page.getByText(`${distance.value.toFixed(1)} mm`).first()).toBeVisible();
  });

  test('a brush stroke changes the volume of a mask, and an earlier version stays', async () => {
    const tumor = async () => (await stored(`${address}/segmentations`)).find((mask) => mask.name === 'Tumor');
    const before = await tumor();
    const volume = `${before.volume_ml.toFixed(before.volume_ml < 10 ? 2 : 1)} mL`;
    await chooseMode('Segment');
    const row = page.getByRole('button', { name: 'Hide Tumor', exact: true }).last().locator('xpath=..');
    await row.getByText('Tumor', { exact: true }).click();
    await expect(row).toContainText(volume);
    await chooseTool('Brush');
    const [x, y] = await placeIn('Axial', 0.45, 0.4);
    await expect(async () => {
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 40, y + 20, { steps: 6 });
      await page.mouse.up();
      await expect(row).not.toContainText(volume, { timeout: 5000 }); // not before the mask has arrived
    }).toPass({ timeout: 60_000 });
    const painted = await row.innerText();
    await page.keyboard.press('Control+z');
    await expect(row).toContainText(volume);
    await page.keyboard.press('Control+Shift+z');
    await expect.poll(() => row.innerText()).toBe(painted);

    await expect.poll(async () => (await tumor()).version, { timeout: 60_000 }).toBeGreaterThan(before.version);
    const after = await tumor();
    expect(after.volume_ml).toBeGreaterThan(before.volume_ml);
    expect(after.mesh_outdated).toBe(true);
    const versions = await stored(`/segmentations/${after.id}/versions`);
    expect(versions.find((version) => version.version === before.version).volume_ml).toBeCloseTo(before.volume_ml, 3);
  });

  test('a corrected surface is a new version of real geometry, and the original stays', async () => {
    const before = await structure('Tumor');
    await chooseMode('Edit model');
    // Its mask was chosen in the test before, and the surface with it; a click would take the choice back.
    const smooth = page.getByRole('button', { name: 'Smooth', exact: true });
    const row = page.getByRole('button', { name: 'Hide Tumor', exact: true }).first().locator('xpath=..');
    if (!(await smooth.isVisible())) await row.getByText('Tumor', { exact: true }).click();
    await page.getByRole('radio', { name: 'Stronger' }).click();
    await smooth.click();
    await expect.poll(async () => (await structure('Tumor')).current_version.kind, { timeout: 120_000 }).toBe('edited');
    const after = await structure('Tumor');
    expect(after.original_version.sha256).toBe(before.original_version.sha256);
    expect(after.current_version.sha256).not.toBe(before.current_version.sha256);
    expect(after.current_version.volume_ml).toBeLessThan(before.current_version.volume_ml); // this method shrinks a little
    expect(after.current_version.deviation.max_mm).toBeGreaterThan(0);
    await page.keyboard.press('Control+z');
    await expect.poll(async () => (await structure('Tumor')).current_version.id, { timeout: 120_000 }).toBe(before.original_version.id);
  });

  test('an approach is simulated step by step without touching the reconstructed anatomy', async () => {
    const skull = await structure('Skull');
    await chooseMode('Surgery');
    await pane('3D').hover();
    await page.keyboard.press('4'); // from the right, where the tumor is
    for (const [index, [tool, name]] of [['Skin incision', 'Skin incision'], ['Craniotomy', 'Craniotomy'], ['Dura', 'Dural opening']].entries()) {
      await chooseTool(tool);
      await clickIn('3D', 0.5, 0.45);
      await expect(page.getByRole('button', { name: 'Apply', exact: false }).or(page.getByText(/Enter/)).first()).toBeVisible();
      await page.keyboard.press('Enter');
      await expect(steps().nth(index + 1)).toHaveAccessibleName(`Step ${index + 2}: ${name}, 1 operation`, { timeout: 120_000 });
      await saved();
    }
    await chooseTool('Resect');
    await page.getByRole('combobox', { name: 'How', exact: true }).click();
    await page.getByRole('option', { name: /^Remove completely/ }).click();
    await page.getByRole('button', { name: 'Remove from Tumor' }).click();
    await expect(page.getByRole('img', { name: '100% resected' })).toBeVisible({ timeout: 120_000 });
    await saved();

    const [{ id }] = await stored(`${address}/plans`);
    const { stages } = (await stored(`/plans/${id}`)).data;
    expect(stages.map((stage) => stage.kind)).toEqual(['initial', 'scalp_incision', 'craniotomy', 'dural_opening', 'resection']);
    const craniotomy = stages[2].operations[0].metrics;
    expect(craniotomy.find((metric) => /outer surface/.test(metric.label)).value).toBeGreaterThan(5);
    // The opened skull is a version of this plan. The one from the images is still the current one.
    const opened = stages[2].objects.find((object) => object.mesh_id === skull.id).version_id;
    const versions = await stored(`/meshes/${skull.id}/versions`);
    const simulated = versions.find((version) => version.id === opened);
    expect(simulated).toMatchObject({ kind: 'simulated', plan_id: id });
    expect(simulated.volume_ml).toBeLessThan(skull.current_version.volume_ml - 1);
    expect((await structure('Skull')).current_version.id).toBe(skull.current_version.id);

    await steps().first().click();
    await expect(page.getByRole('img', { name: '0% resected' })).toBeVisible();
    await steps().last().click();
    await expect(page.getByRole('img', { name: '100% resected' })).toBeVisible();
  });

  test('distances to vessels and fiber tracts are measured from the cavity and kept', async () => {
    const cavity = await distancesFrom('Resection cavity');
    expect(Object.keys(cavity)).toEqual(expect.arrayContaining(['Arteries', 'Corticospinal tracts (synthetic)', 'Brainstem']));
    for (const value of Object.values(cavity)) expect(value).toMatch(/^(\d+(\.\d+)?|Touches|Crosses)$/);
    // The tumor was removed along its border, so its cavity is where the tumor was.
    await steps().first().click();
    const tumor = await distancesFrom('Tumor');
    expect(Number(tumor.Brainstem)).toBeCloseTo(Number(cavity.Brainstem), 0);
    await steps().last().click();

    for (const name of ['Arteries', 'Corticospinal tracts (synthetic)']) {
      const row = page.getByRole('row').filter({ has: page.getByRole('button', { name, exact: true }) }).last();
      await row.getByRole('button', { name: 'Keep in this step' }).click();
      await expect(row.getByRole('button', { name: 'Kept in this step' })).toBeDisabled();
    }
    await saved();
  });

  test('the session goes on where it was left, and the plan is exported', async () => {
    await openWorkstation();
    await expect(steps()).toHaveCount(5);
    await chooseMode('Surgery');
    await expect(page.getByRole('img', { name: '100% resected' })).toBeVisible({ timeout: 120_000 });

    const openExport = async () => {
      await page.getByRole('banner').getByRole('button', { name: 'Export' }).click();
      return page.getByRole('dialog', { name: 'Export' });
    };
    let dialog = await openExport();
    const table = await downloadFrom(page, () => dialog.getByRole('button', { name: 'Measurements (CSV)' }).click());
    const lines = table.content.toString('utf8').trim().split(/\r?\n/);
    expect(lines.filter((line) => /,Clearance,/.test(line))).toHaveLength(2);
    expect(lines.filter((line) => /,Craniotomy,Result of an operation,/.test(line)).length).toBeGreaterThan(3);
    expect(lines.some((line) => /,Remove Tumor: Resected volume,.*,mL,Simulated,/.test(line))).toBe(true);

    if (!(await dialog.isVisible())) dialog = await openExport();
    const report = await downloadFrom(page, () => dialog.getByRole('button', { name: 'Create report' }).click());
    expect(report.content.subarray(0, 5).toString('latin1')).toBe('%PDF-');

    if (!(await dialog.isVisible())) dialog = await openExport();
    await dialog.getByRole('tab', { name: 'Models' }).click();
    await dialog.getByRole('group', { name: 'Structures' }).getByRole('button', { name: 'None' }).click();
    await dialog.getByRole('checkbox', { name: /^Skull/ }).click();
    const model = await downloadFrom(page, () => dialog.getByRole('button', { name: 'Export 1 structure' }).click());
    expect(model.name).toMatch(/\.stl$/);
    const triangles = model.content.readUInt32LE(80);
    expect(triangles).toBeGreaterThan(1000);
    expect(model.content.length).toBe(84 + 50 * triangles);
  });

  // Whether the workstation or the router hears of the step first is decided by the browser.
  test('the Back button of the browser stores the plan first, and asks when that fails', async () => {
    await page.goto(address);
    await page.getByRole('link', { name: 'Open workstation' }).first().click();
    await everythingLoaded();
    await page.route('**/api/**', (route) => (route.request().method() === 'GET' ? route.continue() : route.abort()));
    await page.getByRole('button', { name: 'Hide Skull', exact: true }).click();
    await page.goBack({ waitUntil: 'commit' });
    const question = page.getByRole('dialog').filter({ hasText: 'is not saved' });
    await question.getByRole('button', { name: 'Cancel' }).click();
    await expect(question).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Show Skull', exact: true })).toBeVisible();
    expect(new URL(page.url()).pathname).toBe(`${address}/workstation`);

    await page.unroute('**/api/**');
    await page.goBack({ waitUntil: 'commit' });
    await expect(page.getByRole('link', { name: 'Open workstation' }).first()).toBeVisible();
    expect(new URL(page.url()).pathname).toBe(address);
    const skull = await structure('Skull');
    const plan = (await stored(`${address}/plans`)).sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0];
    const { stages, active_stage_id: active } = (await stored(`/plans/${plan.id}`)).data;
    expect(stages.find((stage) => stage.id === active).objects.find((object) => object.mesh_id === skull.id).visible).toBe(false);
  });
});
