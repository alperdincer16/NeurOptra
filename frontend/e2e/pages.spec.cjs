/* eslint-disable @typescript-eslint/no-require-imports */
const { expect, test } = require('playwright/test');
const { createAccount, createCase, createCaseWithImages, openCases, person, run } = require('./support.cjs');

/** Everything a page complains about: errors of scripts, blocked resources, failed requests. */
function listen(page) {
  const complaints = [];
  page.on('pageerror', (error) => complaints.push(String(error)));
  page.on('console', (message) => { if (message.type() === 'error') complaints.push(message.text()); });
  return complaints;
}

const widths = [390, 820, 1024, 1280, 1440, 1920];

/** A page may be long, but never wider than the window. */
async function expectNoSideScroll(page, path) {
  for (const width of widths) {
    await page.setViewportSize({ width, height: 900 });
    const excess = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(excess, `${path} at ${width} pixels`).toBe(0);
  }
}

test('the landing page introduces the product and leads to an account', async ({ page }) => {
  const complaints = listen(page);
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('From scan to surgical strategy.');
  await expect(page.getByText('NeurOptra is not a medical device').first()).toBeVisible();

  const steps = [
    ['Upload', 'Import patient MRI and CT imaging.'],
    ['Reconstruct', 'Generate patient-specific anatomical models.'],
    ['Edit', 'Refine and manipulate individual anatomical structures.'],
    ['Plan', 'Design and simulate surgical approaches.'],
    ['Export', 'Save, share, and export surgical plans.'],
  ];
  const list = page.getByRole('list').filter({ hasText: steps[0][1] });
  await expect(list.getByRole('listitem')).toHaveCount(5);
  for (const [index, [title, text]] of steps.entries()) {
    const step = list.getByRole('listitem').nth(index);
    await expect(step.getByRole('heading', { name: title })).toBeVisible();
    await expect(step).toContainText(text);
  }

  await page.getByRole('main').getByRole('link', { name: 'Create account' }).first().click();
  await expect(page.getByRole('heading', { name: 'Create an account' })).toBeVisible();
  await page.goBack();
  await page.getByRole('main').getByRole('link', { name: 'Sign in' }).first().click();
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  expect(complaints).toEqual([]);
});

test('the figure of the five steps leaves the words above it free', async ({ page }) => {
  await page.goto('/');
  for (const width of [390, 640, 768, 1024, 1279]) {
    await page.setViewportSize({ width, height: 900 });
    const room = await page.locator('#workflow').evaluate((section) => {
      const words = [...section.querySelectorAll('p')].find((text) => text.textContent.includes('ICBM 152')).getBoundingClientRect();
      // A clip path is not drawn, and the picture that it cuts reaches beyond it.
      const shapes = [...section.querySelectorAll('svg path, svg rect, svg circle, svg line, svg text')].filter((shape) => !shape.closest('clipPath'));
      return Math.min(...shapes.map((shape) => shape.getBoundingClientRect()).filter((box) => box.width + box.height > 0).map((box) => box.top)) - words.bottom;
    });
    expect(room, `at ${width} pixels`).toBeGreaterThan(0);
  }
});

/** Share of a picture whose colors have a hue in this range, in degrees. Pale and dark colors do not count. */
const shareOfHue = (page, picture, from, to) => page.evaluate(async ({ url, from, to }) => {
  const image = new Image();
  image.src = url;
  await image.decode();
  const context = new OffscreenCanvas(image.width, image.height).getContext('2d');
  context.drawImage(image, 0, 0);
  const { data } = context.getImageData(0, 0, image.width, image.height);
  let hits = 0;
  for (let i = 0; i < data.length; i += 4) {
    const [r, g, b] = [data[i], data[i + 1], data[i + 2]];
    const high = Math.max(r, g, b);
    const range = high - Math.min(r, g, b);
    if (high < 60 || range < 0.3 * high) continue;
    const sector = high === r ? (g - b) / range : high === g ? 2 + (b - r) / range : 4 + (r - g) / range;
    const hue = (sector * 60 + 360) % 360;
    if (hue >= from && hue <= to) hits += 1;
  }
  return hits / (data.length / 4);
}, { url: `data:image/png;base64,${picture.toString('base64')}`, from, to });

test('the demonstration on the landing page shows a head layer by layer', async ({ page }) => {
  const complaints = listen(page);
  await page.goto('/');
  const head = page.getByRole('img', { name: /^3D model of a head with a brain tumor/ });
  await expect(head).toBeVisible({ timeout: 60_000 });
  const depth = page.getByRole('radiogroup', { name: 'Layer to show' });
  const names = page.getByRole('list', { name: 'Structures shown' }).getByRole('listitem');
  const green = async () => shareOfHue(page, await head.screenshot(), 70, 100); // the color of the tumor

  await expect(depth.getByRole('radio', { name: 'Inside' })).toBeChecked();
  await expect(names).toHaveText(['Arteries', 'Ventricles', 'Tumor']);
  await expect.poll(green).toBeGreaterThan(0.002);

  // Under each of the other layers the tumor is gone from the picture, not only from the list.
  for (const [layer, structures] of [
    ['Skin', ['Scalp and skin']],
    ['Skull', ['Skull']],
    ['Brain', ['Brain', 'Cerebellum', 'Brainstem', 'Dural venous sinuses', 'Arteries']],
  ]) {
    await depth.getByRole('radio', { name: layer }).click();
    await expect(names).toHaveText(structures);
    await expect.poll(green, { message: `the tumor under the layer ${layer}` }).toBeLessThan(0.0002);
  }
  await depth.getByRole('radio', { name: 'Inside' }).click();
  await expect.poll(green).toBeGreaterThan(0.002);

  // The head turns without a mouse, too.
  const before = await head.screenshot();
  await head.press('ArrowRight');
  await expect.poll(async () => before.equals(await head.screenshot())).toBe(false);
  expect(complaints).toEqual([]);
});

test('without 3D graphics the landing page says so and stays usable', async ({ page }) => {
  await page.addInitScript(() => { HTMLCanvasElement.prototype.getContext = () => null; });
  await page.goto('/');
  await expect(page.getByText('The 3D demonstration could not be shown in this browser. It needs WebGL.')).toBeVisible();
  await expect(page.getByRole('radio', { name: 'Skull' })).toHaveCount(0);
  await page.getByRole('main').getByRole('link', { name: 'Create account' }).first().click();
  await expect(page.getByRole('heading', { name: 'Create an account' })).toBeVisible();
});

test('the tabs beside the screenshots switch the picture', async ({ page }) => {
  await page.goto('/');
  const tabs = page.getByRole('tablist', { name: 'Screenshots' });
  const picture = page.getByRole('tabpanel').getByRole('img');
  const seen = new Set();
  for (const [title, name] of [
    ['Surgical timeline', 'timeline'],
    ['Craniotomy', 'craniotomy'],
    ['Segmentation under review', 'segmentation'],
    ['Slices and model, linked', 'workstation'],
  ]) {
    const tab = tabs.getByRole('tab', { name: title });
    await tab.click();
    await expect(tab).toHaveAttribute('aria-selected', 'true');
    await expect(picture).toHaveCount(1); // one picture at a time
    await expect(picture).toHaveAttribute('src', `/screens/${name}.webp`);
    await expect.poll(() => picture.evaluate((image) => image.complete && image.naturalWidth), { message: `${name} is loaded` }).toBeGreaterThan(1000);
    seen.add(await picture.getAttribute('alt'));
  }
  expect(seen.size).toBe(4); // each picture has a description of its own

  await tabs.getByRole('tab', { name: 'Slices and model, linked' }).press('ArrowDown');
  await expect(picture).toHaveAttribute('src', '/screens/segmentation.webp');
});

test('every link on the public pages leads somewhere', async ({ page, request }) => {
  const complaints = listen(page);
  const waiting = ['/'];
  const visited = new Map(); // path → ids of the elements on that page
  const anchors = [];
  while (waiting.length) {
    const path = waiting.shift();
    if (visited.has(path)) continue;
    const response = await page.goto(path);
    expect(response.status(), path).toBe(200);
    await expect(page.getByRole('heading', { level: 1 }), `level-one headings of ${path}`).toHaveCount(1);
    expect(await page.title(), path).toMatch(/NeurOptra/);
    visited.set(path, await page.evaluate(() => [...document.querySelectorAll('[id]')].map((element) => element.id)));
    await expectNoSideScroll(page, path);
    for (const href of await page.evaluate(() => [...document.querySelectorAll('a[href]')].map((link) => link.getAttribute('href')))) {
      if (href.startsWith('mailto:')) continue;
      expect(href, `a link on ${path}`).toMatch(/^[/#]/); // nothing points outside
      const url = new URL(href, `http://installation${path}`);
      if (url.hash) anchors.push({ from: path, to: url.pathname, id: decodeURIComponent(url.hash.slice(1)) });
      // Pages for signed-in users send visitors to the sign-in page, which is tested elsewhere.
      if (!/^\/(cases|settings|admin)\b/.test(url.pathname)) waiting.push(url.pathname);
    }
  }
  expect([...visited.keys()]).toEqual(expect.arrayContaining(['/', '/privacy', '/terms', '/contact', '/help', '/help/limitations', '/login', '/register', '/forgot-password']));
  for (const { from, to, id } of anchors) expect(visited.get(to), `#${id} on ${to}, linked from ${from}`).toContain(id);
  expect(complaints).toEqual([]);

  const missing = await request.get('/help/no-such-topic');
  expect(missing.status()).toBe(404);
  await page.goto('/no-such-page');
  await expect(page.getByRole('heading', { name: 'There is no page at this address' })).toBeVisible();
});

test('pages of a signed-in user fit every window and report no errors', async ({ page, request }) => {
  const user = await createAccount(request, person('Hanna Vogt'), { institution: `Regional Hospital ${run}` });
  await openCases(page, user);
  const complaints = listen(page);
  const { address } = await createCaseWithImages(page, { name: `A case with a rather long name that has to fit everywhere ${run}`, region: 'Cranial' });
  const paths = [
    '/cases',
    ...['imaging', 'segmentation', 'models', 'plans', 'sharing', 'comments', 'activity'].map((tab) => `${address}?tab=${tab}`),
    ...['profile', 'security', 'preferences', 'storage'].map((section) => `/settings?section=${section}`),
    ...['members', 'policy', 'audit', 'system'].map((section) => `/admin?section=${section}`),
  ];
  for (const path of paths) {
    await page.goto(path);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.getByText(/^Loading/)).toHaveCount(0);
    await expectNoSideScroll(page, path);
  }
  expect(complaints).toEqual([]);
});

test('the content policy is strict and every page gets its own nonce', async ({ request, page }) => {
  const policyOf = async (path) => {
    const response = await request.get(path);
    const policy = response.headers()['content-security-policy'];
    const nonce = /'nonce-([^']+)'/.exec(policy)[1];
    const html = await response.text();
    const scripts = html.match(/<script\b[^>]*>/g) ?? [];
    expect(scripts.length).toBeGreaterThan(0);
    for (const script of scripts) expect(script).toContain(`nonce="${nonce}"`);
    return { policy, nonce };
  };
  const first = await policyOf('/');
  const second = await policyOf('/login');
  expect(first.nonce).not.toBe(second.nonce);
  const rules = Object.fromEntries(first.policy.split('; ').map((rule) => [rule.split(' ')[0], rule.split(' ').slice(1)]));
  expect(rules['script-src']).toEqual(expect.arrayContaining(["'self'", "'strict-dynamic'", "'wasm-unsafe-eval'"]));
  expect(rules['script-src']).not.toContain("'unsafe-inline'");
  for (const [name, sources] of Object.entries({ 'default-src': "'self'", 'connect-src': "'self'", 'frame-ancestors': "'none'", 'base-uri': "'none'", 'object-src': "'none'", 'form-action': "'self'" })) {
    expect(rules[name], name).toEqual([sources]);
  }

  // A script that did not come with the page is not run.
  await page.goto('/privacy');
  const ran = await page.evaluate(() => {
    const script = document.createElement('div');
    script.innerHTML = '<img src="data:," onerror="window.injected = true">';
    document.body.append(script);
    return new Promise((resolve) => { setTimeout(() => resolve(Boolean(window.injected)), 500); });
  });
  expect(ran).toBe(false);
});

test('the theme is remembered in the browser and follows the account', async ({ page, request, browser }) => {
  const dark = () => page.evaluate(() => document.documentElement.classList.contains('dark'));
  await page.goto('/');
  expect(await dark()).toBe(true);
  await page.getByRole('button', { name: /light/i }).click();
  expect(await dark()).toBe(false);
  await page.reload();
  expect(await dark()).toBe(false);
  await page.goto('/help/no-such-topic'); // built in the browser, unlike other pages
  await expect(page.getByRole('heading', { name: 'The user guide has no page at this address' })).toBeVisible();
  await expect(page.getByRole('banner')).toHaveCount(1);
  expect(await dark()).toBe(false);

  const user = await createAccount(request, person('Yuki Tan'));
  await openCases(page, user);
  await page.goto('/settings?section=preferences');
  await page.getByRole('radio', { name: 'Dark' }).click();
  expect(await dark()).toBe(true);
  await page.getByRole('radio', { name: 'Light' }).click();
  await expect.poll(async () => (await (await page.request.get('/api/account/preferences')).json()).theme).toBe('light');

  const elsewhere = await browser.newContext();
  const other = await elsewhere.newPage();
  await openCases(other, user);
  await expect.poll(() => other.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(false);
  await elsewhere.close();
});

test('the pages can be used with the keyboard alone', async ({ page, request }) => {
  const user = await createAccount(request, person('Oskar Lind'));
  await page.goto('/login');
  await expect(page.getByLabel('Email')).toBeFocused();
  await page.keyboard.type(user.email);
  await page.keyboard.press('Tab');
  await page.keyboard.type(user.password);
  await page.keyboard.press('Enter');
  await page.waitForURL('**/cases');
  await expect(page.getByRole('heading', { name: 'Start with a sample case' })).toBeVisible();

  await page.reload();
  await expect(page.getByRole('heading', { name: 'Start with a sample case' })).toBeVisible(); // until then there is nothing in the content to go to
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Skip to content' })).toBeFocused();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('main').locator(':focus')).toHaveCount(1); // past the navigation

  await page.getByRole('button', { name: 'New case' }).focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'New case' });
  await expect(dialog.getByLabel('Case name')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('button', { name: 'New case' })).toBeFocused();

  // From a menu the focus returns to its button when the dialog is closed.
  await createCase(page, { name: `Keyboard ${run}` });
  const actions = page.getByRole('button', { name: 'More actions' });
  const entries = page.getByRole('menuitem');
  for (const [entry, name] of [['Duplicate', 'Duplicate case'], ['Delete permanently', 'Delete this case permanently?']]) {
    await actions.focus();
    await page.keyboard.press('Enter');
    await expect(entries.first()).toBeFocused();
    const position = (await entries.allTextContents()).indexOf(entry);
    for (let index = 1; index <= position; index += 1) {
      await page.keyboard.press('ArrowDown');
      await expect(entries.nth(index)).toBeFocused();
    }
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog', { name }).getByRole('textbox').first()).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(actions).toBeFocused();
  }

  await page.getByRole('button', { name: /^Account/ }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('menuitem', { name: 'Settings' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible();
});
