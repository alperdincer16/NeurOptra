/* eslint-disable @typescript-eslint/no-require-imports */
const { readFileSync } = require('node:fs');
const { expect, test } = require('playwright/test');
const { connect, createAccount, createCase, ctFolder, mailLink, oneTimeCode, openCases, person, run, signIn } = require('./support.cjs');

const status = (page, text) => page.getByRole('status').filter({ hasText: text }).first();

test('an institution is registered, staffed and administered', async ({ page, request, browser }) => {
  const admin = person('Petra Lang');
  const resident = person('Quinn Adler');
  const outsider = await createAccount(request, person('Rosa Diaz'));
  const institution = `University Hospital ${run}`;

  await page.goto('/register');
  await page.getByRole('radio', { name: 'My institution' }).click();
  await page.getByLabel('Institution', { exact: true }).fill(institution);
  await page.getByLabel('Full name').fill(admin.name);
  await page.getByLabel('Work email').fill(admin.email);
  await page.getByLabel('Password', { exact: true }).fill(admin.password);
  await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('heading', { name: 'Confirm your email address' })).toBeVisible();
  await page.goto(await mailLink(request, admin.email, /confirm|verify/i));
  await page.getByRole('button', { name: 'Confirm email address' }).click();
  await expect(page.getByRole('heading', { name: 'Email address confirmed' })).toBeVisible();
  await openCases(page, admin);
  await page.getByRole('button', { name: /^Account/ }).click();
  await page.getByRole('menuitem', { name: 'Administration' }).click();
  await expect(page.getByRole('heading', { level: 1, name: institution })).toBeVisible();

  // Invitation
  await page.getByLabel('Email').fill(resident.email);
  await page.getByRole('combobox', { name: 'Role', exact: true }).click();
  await page.getByRole('option', { name: /Resident/ }).click();
  await page.getByRole('button', { name: 'Send invitation' }).click();
  await expect(page.getByRole('listitem').filter({ hasText: resident.email }).filter({ hasText: 'Resident' })).toBeVisible();
  const elsewhere = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const other = await elsewhere.newPage();
  await other.goto(await mailLink(request, resident.email, /invite|join/i));
  await expect(other.getByRole('heading', { name: `Join ${institution}` })).toBeVisible();
  await expect(other.getByLabel('Email')).toHaveValue(resident.email);
  await other.getByLabel('Full name').fill(resident.name);
  await other.getByLabel('Password', { exact: true }).fill(resident.password);
  await other.getByRole('checkbox').check();
  await other.getByRole('button', { name: 'Create account' }).click();
  await expect(other.getByRole('heading', { name: 'Account created' })).toBeVisible();
  await openCases(other, resident);
  await other.goto('/admin');
  await expect(other.getByRole('heading', { name: 'This page is for administrators' })).toBeVisible();
  await other.goto('/cases');
  const name = `Spinal metastasis ${run}`;
  await createCase(other, { name, region: 'Thoracic spine' });

  // The menu of a member is the only way to disable an account. It is in sight in a narrow window as well.
  await page.reload();
  const menu = page.getByRole('button', { name: `Actions for ${resident.name}` });
  await expect(menu).toBeVisible();
  for (const width of [1024, 768]) {
    await page.setViewportSize({ width, height: 768 });
    const cut = await menu.evaluate((button) => button.getBoundingClientRect().right - button.closest('table').parentElement.getBoundingClientRect().right);
    expect(cut, `at ${width} pixels`).toBeLessThanOrEqual(0);
  }
  await page.setViewportSize({ width: 1440, height: 900 });

  // A new institution does not let cases go outside until its administrator allows it.
  const share = async () => {
    await other.getByLabel('Email').fill(outsider.email);
    await other.getByRole('button', { name: 'Share case' }).click();
  };
  await other.getByRole('tab', { name: 'Sharing' }).click();
  await share();
  await expect(other.getByText(/does not allow sharing cases with people outside/)).toBeVisible();
  await page.goto('/admin?section=policy');
  await page.getByRole('switch', { name: 'Allow sharing outside the institution' }).click();
  await page.getByRole('switch', { name: 'Limit how long shares last' }).click();
  await page.getByLabel('Days a share can last').fill('7');
  await page.getByLabel('Days a share can last').press('Tab');
  await expect(page.getByText('You have changes that are not saved.')).toBeVisible();
  await page.getByRole('button', { name: 'Save policy' }).click();
  await expect(status(page, 'Policy saved')).toBeVisible();
  await share();
  // 30 days were asked for, the policy allows 7, and the page says so.
  const until = new Date(Date.now() + 7 * 86_400_000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  await expect(status(other, 'Case shared')).toContainText(until);
  await expect(other.getByRole('button', { name: `Until ${until}` })).toBeVisible();

  // Somebody lost the phone and the recovery codes: after an administrator removed the second factor, the password alone is enough.
  const call = await connect(other);
  const { secret } = await call('POST', '/account/mfa/setup', { data: { password: resident.password } });
  await call('POST', '/account/mfa/confirm', { data: { code: oneTimeCode(secret) } });
  await page.goto('/admin');
  await page.getByRole('button', { name: `Actions for ${resident.name}` }).click();
  await page.getByRole('menuitem', { name: 'Remove second factor' }).click();
  await page.getByRole('dialog', { name: 'Remove the second factor of this member?' }).getByRole('button', { name: 'Remove second factor' }).click();
  await expect(status(page, 'Second factor removed')).toBeVisible();
  await other.goto('/cases');
  await expect(other).toHaveURL(/\/login/);
  await openCases(other, resident);

  // A colleague leaves: the account is disabled, then the cases get a new owner.
  // Cases of somebody who is still active cannot be taken over.
  await page.goto('/admin');
  await page.getByRole('button', { name: `Actions for ${resident.name}` }).click();
  await page.getByRole('menuitem', { name: 'Disable account' }).click();
  await page.getByRole('dialog', { name: 'Disable this account?' }).getByRole('button', { name: 'Disable account' }).click();
  await expect(status(page, 'Account disabled')).toBeVisible();
  await page.getByRole('button', { name: `Actions for ${resident.name}` }).click();
  await page.getByRole('menuitem', { name: 'Transfer cases' }).click();
  const transfer = page.getByRole('dialog', { name: 'Transfer cases' });
  await transfer.getByRole('combobox', { name: 'New owner' }).click();
  await page.getByRole('option', { name: new RegExp(admin.name) }).click();
  await transfer.getByRole('button', { name: 'Transfer cases' }).click();
  await expect(status(page, '1 case transferred')).toBeVisible();
  await other.goto('/cases');
  await expect(other).toHaveURL(/\/login/);
  await signIn(other, resident);
  await expect(other.getByText(/disabled/i).first()).toBeVisible();
  await elsewhere.close();
  await page.goto('/cases');
  await expect(page.getByRole('link', { name: new RegExp(name) }).first()).toBeVisible();

  // The audit log knows all of it and is intact.
  await page.goto('/admin?section=audit');
  const entry = (action) => page.getByRole('row').filter({ has: page.getByRole('cell', { name: action, exact: true }) });
  await expect(entry('Second factor of a member removed')).toContainText(resident.name);
  await expect(entry('Account disabled')).toContainText(resident.name);
  await expect(entry('Case transferred')).toContainText(`to ${admin.name}`);
  await expect(entry('Sign-in refused')).toContainText('account disabled');
  await page.getByRole('combobox', { name: 'Action' }).click();
  await page.getByRole('option', { name: 'Institution and members: all' }).click();
  await expect(entry('Case transferred')).toHaveCount(0);
  await expect(entry('Member invited')).toHaveCount(1);
  await page.getByRole('button', { name: 'Check integrity' }).click();
  await expect(page.getByText('The log is intact')).toBeVisible();
  const [file] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download all as CSV' }).click()]);
  expect(readFileSync(await file.path(), 'utf8')).toContain('institution.member_disabled');

  // What the server can do, and which models it has.
  await page.goto('/admin?section=system');
  await expect(page.getByRole('region', { name: 'Functions' }).getByText('Automatic segmentation')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'AI models' })).toBeVisible();
});

test('a required second factor has to be set up before going on', async ({ page, request, browser }) => {
  const admin = await createAccount(request, person('Sven Aune'), { institution: `Clinic ${run}` });
  const member = person('Ulla Krohn');
  await openCases(page, admin);

  // Whoever requires one needs one first.
  await page.goto('/admin?section=policy');
  const rule = page.getByRole('switch', { name: 'Require a second factor' });
  await expect(rule).toBeDisabled();
  await page.getByRole('link', { name: 'Settings, Security' }).click();
  await page.getByRole('button', { name: 'Set up second factor' }).click();
  const dialog = page.getByRole('dialog', { name: 'Set up second factor' });
  await dialog.getByLabel('Password', { exact: true }).fill(admin.password);
  await dialog.getByRole('button', { name: 'Continue' }).click();
  const secret = await dialog.locator('code').innerText();
  await dialog.getByLabel(/Enter the code/).fill(oneTimeCode(secret));
  await dialog.getByRole('checkbox').check();
  await dialog.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByText('Signing in needs your authenticator app or a recovery code.')).toBeVisible();
  await page.goto('/admin?section=policy');
  await rule.click();
  await page.getByRole('button', { name: 'Save policy' }).click();
  await expect(status(page, 'Policy saved')).toBeVisible();

  // A member without one cannot go on. The password was given a moment ago and is not asked for again.
  const call = await connect(page);
  await call('POST', '/institution/invitations', { data: { email: member.email, role: 'resident' } });
  const elsewhere = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const other = await elsewhere.newPage();
  await other.goto(await mailLink(request, member.email, /invite|join/i));
  await other.getByLabel('Full name').fill(member.name);
  await other.getByLabel('Password', { exact: true }).fill(member.password);
  await other.getByRole('checkbox').check();
  await other.getByRole('button', { name: 'Create account' }).click();
  await expect(other.getByRole('heading', { name: 'Account created' })).toBeVisible();
  await signIn(other, member);
  await expect(other.getByRole('heading', { name: 'Set up a second factor' })).toBeVisible();
  await other.goto('/cases');
  await expect(other.getByRole('heading', { name: 'Set up a second factor' })).toBeVisible();
  await other.getByRole('button', { name: 'Set up second factor' }).click();
  const theirs = await other.locator('code').innerText();
  await other.getByLabel(/Enter the code/).fill(oneTimeCode(theirs));
  await other.getByRole('checkbox', { name: 'I have saved these codes' }).check();
  await other.getByRole('button', { name: 'Continue' }).click();
  await expect(other).toHaveURL(/\/cases$/);
  await elsewhere.close();

  // And it cannot be turned off again.
  await page.goto('/settings?section=security');
  await page.getByRole('button', { name: 'Turn off' }).click();
  const off = page.getByRole('dialog', { name: 'Turn off the second factor?' });
  await off.getByLabel('Password', { exact: true }).fill(admin.password);
  await off.getByLabel(/recovery code/).fill(oneTimeCode(secret, 1));
  await off.getByRole('button', { name: 'Turn off' }).click();
  await expect(off.getByRole('alert')).toContainText(/institution/i);
});

test('an institution can insist on removing identifying fields', async ({ page, request }, testInfo) => {
  const admin = await createAccount(request, person('Tilda Bergh'), { institution: `Teaching Hospital ${run}` });
  await openCases(page, admin);
  await page.goto('/admin?section=policy');
  await page.getByRole('switch', { name: 'Always remove identifying header fields' }).click();
  await page.getByRole('button', { name: 'Save policy' }).click();
  await expect(status(page, 'Policy saved')).toBeVisible();

  await page.goto('/cases');
  const address = await createCase(page, { name: `Outside examination ${run}`, region: 'Cranial' });
  await page.getByTestId('upload-folder').setInputFiles(ctFolder(testInfo.outputDir));
  await page.getByRole('switch', { name: 'Remove identifying header fields' }).click();
  await expect(page.getByText('The files are stored as they are')).toBeVisible();
  // The parts are held back for a moment, because the notice belongs to the running upload.
  await page.route('**/chunks/*', async (route) => { await new Promise((resolve) => { setTimeout(resolve, 300); }); await route.continue(); });
  await page.getByRole('button', { name: 'Start upload' }).click();
  await expect(page.getByText(/Identifying header fields are removed after all/)).toBeVisible();
  await expect(page.getByText('Imported 1 series')).toBeVisible({ timeout: 90_000 });
  const [series] = await (await page.request.get(`/api${address}/series`)).json();
  expect(series.deidentified).toBe(true);
});

test('a viewer sees what is shared and is not offered to create cases', async ({ page, request, browser }) => {
  const admin = await createAccount(request, person('Ines Dorn'), { institution: `Eye Clinic ${run}` });
  await openCases(page, admin);
  const viewer = person('Theo Lang');
  const call = await connect(page);
  await call('POST', '/institution/invitations', { data: { email: viewer.email, role: 'viewer' } });
  const invitation = new URLSearchParams((await mailLink(request, viewer.email, /invite|join/i)).split('?')[1]).get('token');
  await createAccount(request, viewer, { invitation });

  const elsewhere = await browser.newContext();
  const other = await elsewhere.newPage();
  await openCases(other, viewer);
  await expect(other.getByText('No case has been shared with you yet')).toBeVisible();
  await expect(other.getByRole('button', { name: /New case|sample case/i })).toHaveCount(0);

  const address = await createCase(page, { name: `Orbital lesion ${run}` });
  await call('POST', `${address}/shares`, { data: { email: viewer.email, permission: 'edit' } });
  await other.reload();
  await other.getByRole('link', { name: `Orbital lesion ${run}` }).first().click();
  await expect(other.getByRole('heading', { level: 1, name: `Orbital lesion ${run}` })).toBeVisible();
  await expect(other.getByTestId('upload-files')).toHaveCount(0);
  await expect(other.getByRole('button', { name: 'Edit' })).toHaveCount(0);
  await elsewhere.close();
});
