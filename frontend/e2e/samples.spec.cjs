/* eslint-disable @typescript-eslint/no-require-imports */
const { expect, test } = require('playwright/test');
const { createAccount, openCases, person } = require('./support.cjs');

for (const [region, name] of [['cranial', 'Lena Fuchs'], ['spine', 'Omar Reyes']]) {
  test.describe(`the ${region} sample case`, () => {
    test.describe.configure({ mode: 'serial', timeout: 600_000 });
    let user;
    let address;

    test('is opened with one click and complete', async ({ page, request }) => {
      user = await createAccount(request, person(name));
      await openCases(page, user);
      await page.getByRole('button', { name: `Open the ${region} sample case` }).click();
      await expect(page).toHaveURL(/\/cases\/[0-9a-f]+$/);

      const missing = page.getByText('This sample case is not available yet.');
      await expect(page.getByText('The sample case is ready').or(missing)).toBeVisible({ timeout: 480_000 });
      test.skip(await missing.isVisible(), 'This server does not have the sample case');
      address = new URL(page.url()).pathname;
      for (const tab of ['Imaging', 'Segmentation', 'Models']) await expect(page.getByRole('tab', { name: new RegExp(`^${tab} [1-9]`) })).toBeVisible();
      await expect(page.getByRole('link', { name: 'Open workstation' })).toHaveAttribute('href', `${address}/workstation`);

      // The case belongs to the person and stands in the list like any other.
      await page.goto('/cases');
      await expect(page.getByRole('main').getByRole('listitem').getByText('Sample', { exact: true })).toBeVisible();
    });

    test('allows more structures to be segmented', async ({ page }) => {
      test.skip(!address, 'This server does not have the sample case');
      await openCases(page, user);
      await page.goto(`${address}?tab=segmentation`);

      // What the software can find on the CT is offered with an explanation, everything else with the reason why not.
      const automatic = page.getByRole('region', { name: 'Automatic segmentation' });
      await automatic.getByRole('combobox', { name: 'Images' }).click();
      await page.getByRole('option', { name: /^CT/ }).click();
      await expect(automatic.getByText(`Structures of the ${region === 'spine' ? 'head' : 'spine'} are not listed`)).toBeVisible();
      await automatic.getByRole('button', { name: /must be drawn by hand here, and why$/ }).click();
      const none = automatic.getByText(/^No structure can be segmented automatically/);
      const segmentations = page.getByRole('region', { name: 'Segmentations' }).getByRole('listitem');
      await expect(segmentations.first()).toBeVisible();
      test.skip(await none.isVisible(), 'This server cannot segment images automatically');
      const before = await segmentations.count();
      await automatic.getByRole('checkbox').first().check();
      await automatic.getByRole('button', { name: 'Segment 1 structure' }).click();
      await expect(page.getByText('1 structure segmented')).toBeVisible({ timeout: 480_000 });
      await expect(segmentations).toHaveCount(before + 1);
      await expect(segmentations.last()).toContainText(/Automated|Estimated/);
    });
  });
}
