/* eslint-disable @typescript-eslint/no-require-imports */
const { expect, test } = require('playwright/test');
const { createAccount, createCaseWithImages, mailLink, oneTimeCode, openCases, person, run, signIn, signOut } = require('./support.cjs');

test('a new user registers, confirms the address, signs in and out', async ({ page }) => {
  const user = person('Ada Berg');
  await page.goto('/');
  await page.getByRole('link', { name: 'Create account' }).first().click();
  await expect(page.getByRole('heading', { name: 'Create an account' })).toBeVisible();

  // What the form can check itself is said at the field, and the focus goes there.
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByText('Enter your name.')).toBeVisible();
  await expect(page.getByLabel('Full name')).toBeFocused();
  await page.getByLabel('Full name').fill(user.name);
  await page.getByLabel('Work email').fill(user.email);
  await page.getByLabel('Password', { exact: true }).fill('too short');
  await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByText('Use at least 12 characters.')).toBeVisible();

  // What only the server knows arrives at the same place.
  await page.getByLabel('Password', { exact: true }).fill('password123456');
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByText(/too common or too predictable/)).toBeVisible();
  await expect(page.getByLabel('Full name')).toHaveValue(user.name);

  await page.getByLabel('Password', { exact: true }).fill(user.password);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('heading', { name: 'Confirm your email address' })).toBeVisible();

  // Signing in is refused until the address is confirmed. The answer is the one for a wrong password,
  // so that nobody learns which addresses have an account, and the page offers a new link with it.
  await signIn(page, user);
  await expect(page.getByText(/email address or the password/i)).toBeVisible();
  await expect(page.getByText(/Registered a short time ago\?/)).toBeVisible();
  await page.getByRole('button', { name: 'Send a new link' }).click();
  await page.getByLabel('Development mail').getByRole('link', { name: 'Open link' }).first().click();
  await page.getByRole('button', { name: 'Confirm email address' }).click();
  await expect(page.getByRole('heading', { name: 'Email address confirmed' })).toBeVisible();
  await expect(page).toHaveURL(/\/verify-email$/); // the token is gone from the address
  await page.getByRole('main').getByRole('link', { name: 'Sign in' }).click();

  await page.getByLabel('Email').fill(user.email);
  await page.getByLabel('Password', { exact: true }).fill('not the password');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByText(/email address or the password|email or password/i)).toBeVisible();
  await page.getByLabel('Password', { exact: true }).fill(user.password);
  await page.getByLabel('Password', { exact: true }).press('Enter');
  await expect(page).toHaveURL(/\/cases$/);
  await expect(page.getByRole('heading', { name: 'Start with a sample case' })).toBeVisible();

  await signOut(page);
  await expect(page.getByText('You are signed out.')).toBeVisible();
  await page.goto('/cases');
  await expect(page).toHaveURL(/\/login/);
});

test('a page that needs an account leads to the sign-in and back', async ({ page, request }) => {
  const user = await createAccount(request, person('Bo Lind'));
  await signIn(page, user, { path: '/settings?section=security' });
  await expect(page).toHaveURL(/\/settings\?section=security$/);
  await expect(page.getByRole('heading', { name: 'Second factor' })).toBeVisible();
});

test('a forgotten password can be replaced', async ({ page, request }) => {
  const user = await createAccount(request, person('Cleo Hart'));
  await page.goto('/login');
  await page.getByRole('link', { name: 'Forgot password?' }).click();
  await expect(page.getByRole('heading', { name: 'Reset your password' })).toBeVisible();
  await page.getByLabel('Email').fill(user.email);
  await page.getByRole('button', { name: 'Send link' }).click();
  await expect(page.getByText('Check your email')).toBeVisible();
  await page.goto(await mailLink(request, user.email, /reset|password/i));
  await page.getByLabel('New password').fill(`${user.password}-new`);
  await page.getByRole('button', { name: 'Change password' }).click();
  await expect(page.getByRole('heading', { name: 'Password changed' })).toBeVisible();
  await openCases(page, { ...user, password: `${user.password}-new` });
});

test('a second factor protects the account, and a recovery code replaces the phone', async ({ page, request }) => {
  const user = await createAccount(request, person('Dana Voss'));
  await openCases(page, user);
  await page.goto('/settings?section=security');
  await page.getByRole('button', { name: 'Set up second factor' }).click();
  const dialog = page.getByRole('dialog', { name: 'Set up second factor' });
  // An open session alone is not enough to turn it on.
  await dialog.getByLabel('Password', { exact: true }).fill('not the password');
  await dialog.getByRole('button', { name: 'Continue' }).click();
  await expect(dialog.getByText('This is not your current password.')).toBeVisible();
  await dialog.getByLabel('Password', { exact: true }).fill(user.password);
  await dialog.getByRole('button', { name: 'Continue' }).click();
  await expect(dialog.getByRole('img', { name: /QR code/ })).toBeVisible();
  const secret = await dialog.locator('code').innerText();

  await dialog.getByLabel(/Enter the code/).fill('000000');
  await expect(dialog.getByRole('alert')).toBeVisible();
  await dialog.getByLabel(/Enter the code/).fill(oneTimeCode(secret));
  await expect(dialog.getByRole('heading', { name: 'Save your recovery codes' })).toBeVisible();
  const codes = await dialog.getByRole('list', { name: 'Recovery codes' }).getByRole('listitem').allInnerTexts();
  expect(codes).toHaveLength(10);

  // The codes are shown once, so the dialog cannot be left by accident.
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Continue' })).toBeDisabled();
  await dialog.getByRole('checkbox').check();
  await dialog.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByText('Signing in needs your authenticator app or a recovery code.')).toBeVisible();

  await signOut(page);
  await signIn(page, user);
  await expect(page.getByRole('heading', { name: 'Enter your code' })).toBeVisible();
  await page.getByLabel('Code from your authenticator app').fill(oneTimeCode(secret, 1));
  await expect(page).toHaveURL(/\/cases$/);

  await signOut(page);
  await signIn(page, user);
  await page.getByRole('button', { name: 'Use a recovery code' }).click();
  await page.getByLabel('Recovery code').fill(codes[0]);
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page).toHaveURL(/\/cases$/);

  // A code works once.
  await signOut(page);
  await signIn(page, user);
  await page.getByRole('button', { name: 'Use a recovery code' }).click();
  await page.getByLabel('Recovery code').fill(codes[0]);
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('alert').filter({ hasText: /code/i })).toBeVisible();
  await page.getByLabel('Recovery code').fill(codes[1]);
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page).toHaveURL(/\/cases$/);

  await page.goto('/settings?section=security');
  await page.getByRole('button', { name: 'Turn off' }).click();
  const off = page.getByRole('dialog', { name: 'Turn off the second factor?' });
  await off.getByLabel('Password', { exact: true }).fill(user.password);
  await off.getByLabel(/recovery code/).fill(codes[2]);
  await off.getByRole('button', { name: 'Turn off' }).click();
  await expect(page.getByText('Your account is protected by the password alone.')).toBeVisible();
});

test('changing the password ends the sessions on other devices', async ({ page, request, browser }) => {
  const user = await createAccount(request, person('Eli Moreau'));
  await openCases(page, user);
  const elsewhere = await browser.newContext();
  const other = await elsewhere.newPage();
  await openCases(other, user);

  await page.goto('/settings?section=security');
  await expect(page.getByRole('button', { name: 'End session' })).toHaveCount(1);
  await page.getByLabel('Current password').fill('not the password');
  await page.getByLabel('New password').fill(`${user.password}-new`);
  await page.getByRole('button', { name: 'Change password' }).click();
  await expect(page.getByLabel('Current password')).toHaveAttribute('aria-invalid', 'true');
  await page.getByLabel('Current password').fill(user.password);
  await page.getByRole('button', { name: 'Change password' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Password changed' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'End session' })).toHaveCount(0);

  await other.goto('/settings');
  await expect(other).toHaveURL(/\/login\?next=/);
  await elsewhere.close();
});

test('the profile and the storage are shown and kept up to date', async ({ page, request }) => {
  const user = await createAccount(request, person('Noor Castell'));
  await openCases(page, user);
  await page.goto('/settings');
  await expect(page.getByRole('button', { name: 'Save profile' })).toBeDisabled();
  await page.getByLabel('Full name').fill(`Dr. ${user.name}`);
  await page.getByLabel('Title').fill('MD');
  await page.getByLabel('Specialty').fill('Skull base surgery');
  await page.getByRole('button', { name: 'Save profile' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Profile saved' })).toBeVisible();
  await expect(page.getByRole('button', { name: `Account of Dr. ${user.name}` })).toBeVisible();
  await page.reload();
  await expect(page.getByLabel('Specialty')).toHaveValue('Skull base surgery');

  await page.goto('/settings?section=storage');
  await expect(page.getByText('You do not own any cases yet.')).toBeVisible();
  await page.goto('/cases');
  const { address } = await createCaseWithImages(page, { name: `Stored ${run}` });
  await page.goto('/settings?section=storage');
  const entry = page.getByRole('listitem').filter({ hasText: `Stored ${run}` });
  await expect(entry).toContainText(/[\d.]+ [KM]B/);
  await entry.getByRole('link').click();
  await expect(page).toHaveURL(new RegExp(`${address}$`));
});
