/** Accounts, one-time codes and synthetic images for the end-to-end tests. */
/* eslint-disable @typescript-eslint/no-require-imports */
const { createHmac, randomBytes } = require('node:crypto');
const { gzipSync } = require('node:zlib');
const { expect } = require('playwright/test');

/** Makes addresses and names unique, so that every run is independent of the ones before. */
const run = randomBytes(4).toString('hex');

/** @param {string} name */
const person = (name) => ({
  name: `${name} ${run}`,
  email: `${name.toLowerCase().replace(/[^a-z]+/g, '.')}.${run}@hospital.example`,
  password: 'Gyrus-meridian-47-falx',
});

// ------------------------------------------------------------------------------------ mail

/** The newest link sent to an address, as a path. */
async function mailLink(request, to, subject) {
  let link = null;
  await expect
    .poll(async () => {
      const mails = await (await request.get('/api/dev/outbox')).json();
      const mail = mails.find((entry) => entry.to.toLowerCase() === to.toLowerCase() && subject.test(entry.subject) && entry.link);
      link = mail?.link ?? null;
      return link;
    }, { message: `a mail to ${to} about ${subject}` })
    .not.toBeNull();
  const url = new URL(link);
  return url.pathname + url.search;
}

// -------------------------------------------------------------------------------- accounts

/** Creates and confirms an account through the API, for tests that are about something else. */
async function createAccount(request, account, { institution, invitation } = {}) {
  const answer = await request.post('/api/auth/register', {
    data: {
      email: account.email,
      password: account.password,
      full_name: account.name,
      account_type: institution ? 'institutional' : 'individual',
      ...(institution ? { institution_name: institution } : {}),
      ...(invitation ? { invite_token: invitation } : {}),
    },
  });
  expect(answer.status(), await answer.text()).toBe(201);
  if (invitation) return account; // the invitation already proved the address
  const path = await mailLink(request, account.email, /confirm|verify/i);
  const token = new URLSearchParams(path.split('?')[1]).get('token');
  expect((await request.post('/api/auth/verify-email', { data: { token } })).ok()).toBe(true);
  return account;
}

/** Fills in the sign-in form. */
async function signIn(page, account, { path = '/login' } = {}) {
  await page.goto(path);
  await page.getByLabel('Email').fill(account.email);
  await page.getByLabel('Password', { exact: true }).fill(account.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
}

/** Signs in and waits for the case list. */
async function openCases(page, account) {
  await signIn(page, account);
  await expect(page).toHaveURL(/\/cases$/);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
}

async function signOut(page) {
  await page.getByRole('button', { name: /^Account/ }).click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/\/login/);
}

/** The code an authenticator app shows (RFC 6238). The server accepts each code once, so a test
 *  that needs a second one takes that of the next 30 seconds, which is accepted early. */
function oneTimeCode(secret, ahead = 0) {
  const bits = [...secret.replace(/\s|=/g, '').toUpperCase()].map((letter) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(letter).toString(2).padStart(5, '0')).join('');
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => Number.parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + ahead));
  const mac = createHmac('sha1', key).update(counter).digest();
  const offset = mac[19] & 15;
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

// ------------------------------------------------------------------------- synthetic images

/** Intensity of a simple head at a position in mm from its center: skin, skull, fluid, brain, ventricles. */
function headIntensity(x, y, z, noise) {
  const radius = Math.hypot(x / 70, y / 85, z / 65);
  if (radius > 1) return noise * 6;
  if (radius > 0.94) return 620 + noise * 30;
  if (radius > 0.87) return 90 + noise * 20;
  if (radius > 0.84) return 180 + noise * 20;
  if (Math.hypot((Math.abs(x) - 12) / 7, (y - 4) / 26, (z - 8) / 11) < 1) return 170 + noise * 20;
  return (radius > 0.72 ? 430 : 640) + noise * 25;
}

/** The same numbers in every run. */
function createNoise(seed = 7) {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648 - 0.5;
  };
}

/** A small T1-weighted head as a compressed NIfTI-1 file. */
function headNifti({ size = 56, spacing = 3.2 } = {}) {
  const header = Buffer.alloc(352);
  header.writeInt32LE(348, 0);
  [3, size, size, size, 1, 1, 1, 1].forEach((value, index) => header.writeInt16LE(value, 40 + index * 2));
  header.writeInt16LE(4, 70); // int16
  header.writeInt16LE(16, 72);
  [1, spacing, spacing, spacing].forEach((value, index) => header.writeFloatLE(value, 76 + index * 4));
  header.writeFloatLE(352, 108);
  header.writeFloatLE(1, 112);
  header.writeUInt8(2, 123); // millimeters
  header.write('T1 MPRAGE', 148, 'latin1');
  header.writeInt16LE(1, 254); // sform: scanner coordinates
  const origin = (-spacing * (size - 1)) / 2;
  [[spacing, 0, 0, origin], [0, spacing, 0, origin], [0, 0, spacing, origin]].flat().forEach((value, index) => header.writeFloatLE(value, 280 + index * 4));
  header.write('n+1\0', 344, 'latin1');
  const voxels = Buffer.alloc(size ** 3 * 2);
  const noise = createNoise();
  let at = 0;
  for (let k = 0; k < size; k += 1) for (let j = 0; j < size; j += 1) for (let i = 0; i < size; i += 1) {
    voxels.writeInt16LE(Math.max(0, Math.round(headIntensity(origin + i * spacing, origin + j * spacing, origin + k * spacing, noise()))), at);
    at += 2;
  }
  return { name: 'subject_T1w.nii.gz', mimeType: 'application/gzip', buffer: gzipSync(Buffer.concat([header, voxels])) };
}

/** One element of a DICOM data set, explicit VR little endian. */
function element(group, number, vr, value) {
  let content = Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'latin1');
  if (content.length % 2) content = Buffer.concat([content, Buffer.from(vr === 'UI' ? '\0' : ' ', 'latin1')]);
  const long = vr === 'OW' || vr === 'OB';
  const head = Buffer.alloc(long ? 12 : 8);
  head.writeUInt16LE(group, 0);
  head.writeUInt16LE(number, 2);
  head.write(vr, 4, 'latin1');
  if (long) head.writeUInt32LE(content.length, 8);
  else head.writeUInt16LE(content.length, 6);
  return Buffer.concat([head, content]);
}
const short = (value) => {
  const buffer = Buffer.alloc(2);
  buffer.writeUInt16LE(value & 0xffff);
  return buffer;
};

/** A CT examination of a made-up patient, one file per slice. */
function headCt({ slices = 24, size = 64, patient = 'DOE^JANE^TEST' } = {}) {
  const root = `1.2.826.0.1.3680043.10.1234.${Number.parseInt(run, 16)}`;
  const pixel = 3.2;
  const thickness = 6;
  const noise = createNoise(11);
  return Array.from({ length: slices }, (_, slice) => {
    const z = (slice - (slices - 1) / 2) * thickness;
    const voxels = Buffer.alloc(size * size * 2);
    for (let row = 0; row < size; row += 1) for (let column = 0; column < size; column += 1) {
      const x = (column - (size - 1) / 2) * pixel;
      const y = (row - (size - 1) / 2) * pixel;
      const radius = Math.hypot(x / 70, y / 85, z / 65);
      const hounsfield = radius > 1 ? -1000 : radius > 0.94 ? 40 : radius > 0.87 ? 1100 : radius > 0.84 ? 5 : 34;
      voxels.writeInt16LE(Math.round(hounsfield + noise() * 8), (row * size + column) * 2);
    }
    const instance = `${root}.3.${slice + 1}`;
    const ctStorage = '1.2.840.10008.5.1.4.1.1.2';
    const meta = Buffer.concat([
      element(0x0002, 0x0001, 'OB', Buffer.from([0, 1])),
      element(0x0002, 0x0002, 'UI', ctStorage),
      element(0x0002, 0x0003, 'UI', instance),
      element(0x0002, 0x0010, 'UI', '1.2.840.10008.1.2.1'),
      element(0x0002, 0x0012, 'UI', `${root}.9`),
    ]);
    const length = Buffer.alloc(4);
    length.writeUInt32LE(meta.length);
    const data = [
      element(0x0008, 0x0008, 'CS', 'ORIGINAL\\PRIMARY\\AXIAL'),
      element(0x0008, 0x0016, 'UI', ctStorage),
      element(0x0008, 0x0018, 'UI', instance),
      element(0x0008, 0x0020, 'DA', '20260114'),
      element(0x0008, 0x0060, 'CS', 'CT'),
      element(0x0008, 0x0070, 'LO', 'NeurOptra test data'),
      element(0x0008, 0x0080, 'LO', 'General Hospital'),
      element(0x0008, 0x103e, 'LO', 'Head thin bone'),
      element(0x0010, 0x0010, 'PN', patient),
      element(0x0010, 0x0020, 'LO', 'MRN-0815'),
      element(0x0010, 0x0030, 'DA', '19610203'),
      element(0x0010, 0x0040, 'CS', 'F'),
      element(0x0018, 0x0050, 'DS', thickness),
      element(0x0018, 0x0060, 'DS', 120),
      element(0x0018, 0x5100, 'CS', 'HFS'),
      element(0x0020, 0x000d, 'UI', `${root}.1`),
      element(0x0020, 0x000e, 'UI', `${root}.2`),
      element(0x0020, 0x0011, 'IS', 2),
      element(0x0020, 0x0013, 'IS', slice + 1),
      element(0x0020, 0x0032, 'DS', `${(-(size - 1) / 2) * pixel}\\${(-(size - 1) / 2) * pixel}\\${z}`),
      element(0x0020, 0x0037, 'DS', '1\\0\\0\\0\\1\\0'),
      element(0x0020, 0x0052, 'UI', `${root}.4`),
      element(0x0028, 0x0002, 'US', short(1)),
      element(0x0028, 0x0004, 'CS', 'MONOCHROME2'),
      element(0x0028, 0x0010, 'US', short(size)),
      element(0x0028, 0x0011, 'US', short(size)),
      element(0x0028, 0x0030, 'DS', `${pixel}\\${pixel}`),
      element(0x0028, 0x0100, 'US', short(16)),
      element(0x0028, 0x0101, 'US', short(16)),
      element(0x0028, 0x0102, 'US', short(15)),
      element(0x0028, 0x0103, 'US', short(1)),
      element(0x0028, 0x1050, 'DS', 40),
      element(0x0028, 0x1051, 'DS', 400),
      element(0x0028, 0x1052, 'DS', 0),
      element(0x0028, 0x1053, 'DS', 1),
      element(0x7fe0, 0x0010, 'OW', voxels),
    ];
    return {
      name: `IM${String(slice + 1).padStart(4, '0')}.dcm`,
      mimeType: 'application/dicom',
      buffer: Buffer.concat([Buffer.alloc(128), Buffer.from('DICM'), element(0x0002, 0x0000, 'UL', length), meta, ...data]),
    };
  });
}

/** Creates a case through the form and returns its address. */
async function createCase(page, { name, identifier, region, pathology }) {
  await page.getByRole('button', { name: /^(New case|Create a case|Create case|Start with your own images)/ }).first().click();
  const dialog = page.getByRole('dialog', { name: 'New case' });
  await dialog.getByLabel('Case name').fill(name);
  if (identifier) await dialog.getByLabel('Case identifier').fill(identifier);
  if (region) {
    await dialog.getByLabel('Region').click();
    await page.getByRole('option', { name: region, exact: true }).click();
  }
  if (pathology) await dialog.getByLabel('Pathology').fill(pathology);
  await dialog.getByRole('button', { name: 'Create case' }).click();
  await expect(page).toHaveURL(/\/cases\/[^/?]+/);
  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
  return new URL(page.url()).pathname;
}

module.exports = { run, person, mailLink, createAccount, signIn, openCases, signOut, oneTimeCode, headNifti, headCt, createCase };
