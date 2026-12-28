/** Accounts, one-time codes and synthetic images for the end-to-end tests. */
/* eslint-disable @typescript-eslint/no-require-imports */
const { createHmac, randomBytes } = require('node:crypto');
const { mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { gunzipSync, gzipSync } = require('node:zlib');
const { expect } = require('playwright/test');

/** Makes addresses and names unique, so that every run is independent of the ones before. */
const run = randomBytes(4).toString('hex');

let people = 0;
/** Somebody nobody has met before, even if two tests use the same name. */
const person = (name) => {
  const id = `${run}${(people += 1).toString(36)}`;
  return { name: `${name} ${id}`, email: `${name.toLowerCase().replace(/[^a-z]+/g, '.')}.${id}@hospital.example`, password: 'Gyrus-meridian-47-falx' };
};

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

/**
 * The header of a NIfTI-1 image of 16-bit numbers around the origin of the scanner. The voxels
 * follow in the same file, or, for a pair, in a file of their own.
 */
function niftiHeader({ size, spacing, description = '', pair = false }) {
  const header = Buffer.alloc(pair ? 348 : 352);
  header.writeInt32LE(348, 0);
  [3, size, size, size, 1, 1, 1, 1].forEach((value, index) => header.writeInt16LE(value, 40 + index * 2));
  header.writeInt16LE(4, 70); // int16
  header.writeInt16LE(16, 72);
  [1, spacing, spacing, spacing].forEach((value, index) => header.writeFloatLE(value, 76 + index * 4));
  header.writeFloatLE(pair ? 0 : 352, 108);
  header.writeFloatLE(1, 112);
  header.writeUInt8(2, 123); // millimeters
  header.write(description, 148, 'latin1');
  header.writeInt16LE(1, 254); // sform: scanner coordinates
  const origin = (-spacing * (size - 1)) / 2;
  [[spacing, 0, 0, origin], [0, spacing, 0, origin], [0, 0, spacing, origin]].flat().forEach((value, index) => header.writeFloatLE(value, 280 + index * 4));
  header.write(pair ? 'ni1\0' : 'n+1\0', 344, 'latin1');
  return header;
}

/** A small T1-weighted head as a compressed NIfTI-1 file. */
function headNifti({ size = 56, spacing = 3.2 } = {}) {
  const origin = (-spacing * (size - 1)) / 2;
  const voxels = Buffer.alloc(size ** 3 * 2);
  const noise = createNoise();
  let at = 0;
  for (let k = 0; k < size; k += 1) for (let j = 0; j < size; j += 1) for (let i = 0; i < size; i += 1) {
    voxels.writeInt16LE(Math.max(0, Math.round(headIntensity(origin + i * spacing, origin + j * spacing, origin + k * spacing, noise()))), at);
    at += 2;
  }
  return { name: 'subject_T1w.nii.gz', mimeType: 'application/gzip', buffer: gzipSync(Buffer.concat([niftiHeader({ size, spacing, description: 'T1 MPRAGE' }), voxels])) };
}

/**
 * A folder with two scans whose files have the same names: voxels of 1 mm with values around 100, and
 * of 2 mm with values around 200. A third folder holds a header without its voxels.
 */
function pairFolders(parent) {
  const folder = join(parent, 'study');
  for (const [name, spacing] of [['first', 1], ['second', 2], ['third', 3]]) {
    mkdirSync(join(folder, name), { recursive: true });
    writeFileSync(join(folder, name, 'T1.hdr'), niftiHeader({ size: 20, spacing, pair: true }));
    if (name === 'third') continue;
    const voxels = Buffer.alloc(20 ** 3 * 2);
    for (let at = 0; at < voxels.length; at += 2) voxels.writeInt16LE(spacing * 100 - 3 + ((at / 2) % 7), at);
    writeFileSync(join(folder, name, 'T1.img'), voxels);
  }
  return folder;
}

/** Mean value of the voxels in a compressed NIfTI-1 file. */
function meanOf(file) {
  const content = gunzipSync(file);
  const [bytes, read] = { 4: [2, 'readInt16LE'], 16: [4, 'readFloatLE'], 512: [2, 'readUInt16LE'] }[content.readInt16LE(70)];
  const [slope, intercept] = [content.readFloatLE(112) || 1, content.readFloatLE(116)];
  let sum = 0;
  let count = 0;
  for (let at = content.readFloatLE(108); at < content.length; at += bytes) {
    sum += content[read](at) * slope + intercept;
    count += 1;
  }
  return sum / count;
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

/** Creates a case through the form of the case list and returns its address. */
async function createCase(page, { name, identifier, region, pathology }) {
  await page.getByRole('button', { name: 'New case' }).first().click(); // an empty list offers it a second time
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

/** Clicks what starts a download and returns the name and the content of the file. */
async function downloadFrom(page, start) {
  const waiting = page.waitForEvent('download');
  await start();
  const download = await waiting;
  return { name: download.suggestedFilename(), content: readFileSync(await download.path()) };
}

/** Writes an examination of one CT series into a folder and returns the folder. */
function ctFolder(directory) {
  const folder = join(directory, 'examination');
  mkdirSync(folder, { recursive: true });
  for (const { name, buffer } of headCt()) writeFileSync(join(folder, name), buffer);
  return folder;
}

// ------------------------------------------------------------------- what the workstation does

/** Requests with the session of a page, for things that are otherwise made in the workstation. */
async function connect(page) {
  const { csrf_token: token } = await (await page.request.get('/api/auth/session')).json();
  return async (method, path, options = {}) => {
    const answer = await page.request.fetch(`/api${path}`, { method, ...options, headers: { 'X-CSRF-Token': token, ...options.headers } });
    expect(answer.ok(), `${method} ${path}: ${answer.status()}`).toBe(true);
    return answer.status() === 204 ? null : answer.json();
  };
}

/** Creates a case with one imported T1 series and returns its address and the series. */
async function createCaseWithImages(page, details) {
  const address = await createCase(page, details);
  await page.getByTestId('upload-files').setInputFiles([headNifti()]);
  await page.getByRole('button', { name: 'Start upload' }).click();
  await expect(page.getByText('Imported 1 series')).toBeVisible({ timeout: 90_000 });
  const call = await connect(page);
  const [series] = await call('GET', `${address}/series`);
  return { address, series, call };
}

/** Saves a ball as the mask of a new segmentation. Center and radius are in voxels. */
async function drawBall(call, address, series, { name, structure, center, radius }) {
  const created = await call('POST', `${address}/segmentations`, { data: { series_id: series.id, name, structure } });
  return paintBall(call, series, created, { center, radius, note: 'Drawn by hand' });
}

/** Replaces the mask of a segmentation by a ball, as its next version. */
async function paintBall(call, series, segmentation, { center, radius, note }) {
  const [nx, ny, nz] = series.dims;
  const mask = Buffer.alloc(nx * ny * nz);
  for (let k = 0; k < nz; k += 1) for (let j = 0; j < ny; j += 1) for (let i = 0; i < nx; i += 1) {
    if (Math.hypot(i - center[0], j - center[1], k - center[2]) <= radius) mask[i + nx * (j + ny * k)] = 1;
  }
  return call('PUT', `/segmentations/${segmentation.id}/mask`, {
    data: mask,
    headers: { 'Content-Type': 'application/octet-stream', 'X-Base-Version': String(segmentation.version), 'X-Edit-Note': note },
  });
}

/** Waits for a job and returns it. */
async function finished(call, job) {
  let last = job;
  await expect.poll(async () => (last = await call('GET', `/jobs/${job.id}`)).status, { timeout: 60_000 }).toBe('done');
  return last;
}

/** A box between two corners as a surface in the binary format of the API (docs/API.md, section 2). */
function boxSurface([x0, y0, z0], [x1, y1, z1]) {
  const corners = [0, 1, 2, 3, 4, 5, 6, 7].map((n) => [n & 1 ? x1 : x0, n & 2 ? y1 : y0, n & 4 ? z1 : z0]);
  const triangles = [0, 2, 1, 1, 2, 3, 4, 5, 6, 5, 7, 6, 0, 1, 4, 1, 5, 4, 2, 6, 3, 3, 6, 7, 0, 4, 2, 2, 4, 6, 1, 3, 5, 3, 7, 5];
  // Differences to the previous value, with all lowest bytes first
  const planes = (values) => Buffer.concat([0, 8, 16, 24].map((shift) => Buffer.from(values.map((value) => (value >>> shift) & 255))));
  const differences = (values) => values.map((value, index) => (index ? (value - values[index - 1]) >>> 0 : value >>> 0));
  const bits = (value) => {
    const buffer = Buffer.alloc(4);
    buffer.writeFloatLE(value);
    return buffer.readUInt32LE();
  };
  const head = Buffer.alloc(16);
  head.write('NPMG', 'latin1');
  [1, corners.length, triangles.length / 3].forEach((value, index) => head.writeUInt32LE(value, 4 + index * 4));
  return Buffer.concat([
    head,
    ...[0, 1, 2].map((axis) => planes(differences(corners.map((corner) => bits(corner[axis]))))),
    planes(differences(triangles).map((value) => ((value << 1) ^ (value >> 31)) >>> 0)),
  ]);
}

/** A plan with one stage per name; every stage shows the given models. */
function planData(meshes, stages) {
  const now = new Date().toISOString();
  return {
    schema: 1,
    active_stage_id: 'stage-1',
    viewpoints: [],
    critical_mesh_ids: [],
    stages: stages.map(({ name, kind, measurements = [] }, index) => ({
      id: `stage-${index + 1}`,
      name,
      kind,
      notes: '',
      created_at: now,
      updated_at: now,
      based_on: index ? { stage_id: `stage-${index}`, updated_at: now } : null,
      objects: meshes.map((mesh) => ({ mesh_id: mesh.id, version_id: mesh.current_version.id, visible: true, opacity: 1, color: mesh.color, wireframe: false, locked: false, transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], flap: null })),
      camera: null,
      clips: [],
      measurements: measurements.map((entry, number) => ({ id: `measure-${index}-${number}`, points: [], source: 'model', mesh_version_ids: [], created_at: now, ...entry })),
      annotations: [],
      trajectories: [],
      operations: [],
    })),
  };
}

module.exports = {
  run, person, mailLink, createAccount, signIn, openCases, signOut, oneTimeCode, headNifti, pairFolders, meanOf, headCt, createCase, downloadFrom, ctFolder,
  connect, createCaseWithImages, drawBall, paintBall, finished, boxSurface, planData,
};
