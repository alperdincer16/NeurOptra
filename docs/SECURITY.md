# Security

What NeurOptra protects, how, and where that is in the code; which tests check it; what is missing; and
what the people who run a server have to add. `docs/DEPLOYMENT.md` says how to set a server up.

> NeurOptra is for research and education. It is not a medical device. It has no regulatory clearance and
> no certification of any kind, and it has not been clinically validated. No compliance with HIPAA, GDPR
> or any other regulation has been established. **Nobody outside of the project has reviewed its security,
> and there was no penetration test.** Everything below was written and tested by the people who built it.

## Contents

- [Threats in short](#threats-in-short)
- [Controls](#controls)
- [Tests](#tests)
- [Known gaps](#known-gaps)
- [What a deployment must add](#what-a-deployment-must-add)
- [Reporting a weakness](#reporting-a-weakness)

## Threats in short

Worth protecting are the images of patients and everything derived from them, names and notes of cases,
plans, accounts, the keys, and the record of who did what.

| Who or what | What is done about it | What remains |
|---|---|---|
| A stranger who can reach the server | Every address needs a signed-in person, except those for signing in and the state of the server. Guessing passwords is limited and slow, and answers do not tell whether an account exists | Anybody with a mail address can register an account of their own, unless registration is limited to invitations |
| Somebody with an account who wants the cases of others | One place decides about access, for every request. What a person may not see looks as if it did not exist. Institutions are separate, and their administrators see no cases they were not given | Mistakes in this code. A test tries every address as a stranger |
| Somebody who was given access and does more | Viewing, editing and owning are separate rights. Access can end by itself, and ends at once when it is taken away | What has been downloaded cannot be taken back |
| Another website that is open in the same browser | The cookie is not sent along, changes need a second code, pages cannot be embedded, and only scripts of NeurOptra run | Extensions of the browser and programs on the computer |
| A stolen disk, bucket or backup | Every file is encrypted with the key of its case; keys are not stored next to it | The database contains names and notes as readable text. It needs an encrypted disk and encrypted backups |
| Files made to do harm | Limits for number, size and compression, names are cleaned so that none leads out of its directory, contents decide what a file is, nothing from a file is run | A fault in one of the libraries that read images, see [Known gaps](#known-gaps) |
| Somebody who wants to hide what they did | The audit trail cannot be changed by the program, and changes by others are noticed | Somebody who has both the database and the secret key |
| Administrators of the server | | They have the keys and can read everything. Choose them accordingly |
| Overload | Limits for the size of requests and uploads, for the storage of an account, and for the time of a job; the reverse proxy limits what needs no account | Somebody with an account can keep the workers busy. Floods have to be stopped in the network |

## Controls

Paths are relative to `backend/neuroptra/` unless they start with another directory.

### Accounts and signing in

- **Passwords** are hashed with Argon2id (64 MB, 3 rounds). They need 12 characters, must not contain the
  name in the email address, and must not be in a bundled list of common ones, also not with the usual
  replacements of letters. `security/passwords.py`
- **Guessing** is limited to 5 failures per account and 30 per network address in 15 minutes. An attempt
  counts before the password is checked, so that parallel requests cannot slip past. All addresses of an
  IPv6 connection count as one. The same limit holds for the codes of the second factor.
  `security/lockout.py`
- **No hints about accounts.** Signing in, registering, a forgotten password and a repeated confirmation
  give the same answer, after the same work and the same time, whether or not the account exists. The
  owner of an existing account gets an email instead. An address that was never confirmed gets the answer
  of a wrong password, and the page offers a new confirmation link with every refused sign-in. Two hints
  remain: whoever holds the link of an invitation learns that the invited address has an account, and
  somebody who is signed in learns it when they share a case with an address. Sharing answers that an
  address has no usable account at most 20 times per hour, and each such answer is recorded, without the
  address. `api/auth.py`, `services/accounts.py`, `services/sharing.py`
- **Links in emails** contain 256 random bits, work once and expire: confirming an address after 48 hours,
  a new password after 60 minutes, invitations after 7 days. The database has only their hash. An address
  gets at most three messages of a kind per hour. For invitations the count is one per institution, so
  that a stranger who registers one cannot use up the messages of another, and an institution sends at
  most 50 per hour in all. The email about a shared case names the address of the owner and nothing about
  the case, and one person gets at most five a day from the same owner. The email of an invitation does
  not carry the name of the institution, because anybody can register one under any name. An invitation
  that is replaced or withdrawn stops working at once.
- **Second factor**: codes of an authenticator app (TOTP), each accepted once. The secret is encrypted
  with the master key. Ten recovery codes work once each and are stored as hashes. An institution can
  demand it; open sessions then stop working until it is set up. Turning it on takes the password, so that
  an open session on an unattended screen is not enough to lock its owner out. The only exception is an
  institution that demands it, within ten minutes after signing in. An administrator who demands it needs
  one first. `security/totp.py`, `services/accounts.py`
- Changing the password signs out all other devices. The owner gets an email about a new password, a
  second factor that was turned on or off, and a used recovery code.

### Sessions and requests from other websites

- The cookie has a random token and nothing else; the database has its hash. It is `HttpOnly`,
  `SameSite=Strict` and, except in development, `Secure`, and the token changes when somebody signs in and
  when the second factor is passed. `security/sessions.py`
- A session ends after 30 minutes without use (5 to 240, set by the institution) and after 12 hours in any
  case. Requests that the page makes by itself do not count as use. People see their sessions and can end
  each of them.
- Every change needs a code that belongs to the session and that only NeurOptra's own pages can read.
  Changes that the browser marks as coming from another website are refused, with or without a session. No
  answer allows another website to read it (no CORS). `deps.py`, `middleware.py`

### Who may do what

`access.py` is the only place where this is decided:

| | Sees the case | Comments, copies it | Changes it | Shares, archives, deletes it |
|---|---|---|---|---|
| Owner | yes | yes | yes | yes |
| Shared for editing | yes | yes | yes | no |
| Shared for viewing | yes | yes | no | no |
| Role `viewer`, with any share or as the owner | yes | no | no | no |
| Administrator of the institution, without a share | no | no | no | no |

Nobody can change an archived case, not even its owner, until the owner makes it active again. The server
checks this for every request that changes something, and once more right before it stores the result. Only an
upload that was still on its way can be given up, which deletes what has arrived of it. A case cannot be
archived while a job is still working in it, so that nothing is added to it afterwards.

- **Institutions** are joined by invitation only. Moving an existing account into one takes its password
  and, where it has one, its second factor. Sharing with people outside is off until an
  administrator allows it, and turning it off again ends it at once. Shares can expire; the institution
  can set the longest time.
- What a person may not see answers 404, exactly like something that does not exist.
- **Forgetting a check is hard**: every address with an identifier needs a guard that loads the object
  through its case. The server refuses to start if one has none. `deps.py`, `api/protection.py`
- An administrator manages members, roles and rules and reads the audit trail. Changes and a downloaded
  trail leave an entry there.
- **Cases of somebody who left**: an administrator can give them to another member, but only after the
  account was disabled. Every case that moves leaves an entry that says who moved it, from whom and to
  whom. This also means that an administrator can disable an account, move its cases to themselves and
  enable it again. The trail shows it, the person is signed out, and an email tells them how many cases
  were moved, if a mail server is set up.

### Encryption

- **Files.** Every case has its own random key, encrypted with the master key. Files are encrypted with
  AES-256-GCM in pieces of 1 MB. Each piece is bound to its position, its file and its case, so nothing
  can be exchanged, reordered or cut off without being noticed. No piece leaves the server before it has
  been checked. `storage/crypto.py`, `storage/vault.py`
- **The master key** comes from the settings and can be replaced while people work. `security/keys.py`,
  `security/rotation.py`
- **Deleting** a case destroys its key first, then the files, then the rows. `docs/DEPLOYMENT.md` says
  what this cannot promise.
- **Decrypted files** exist only while a job or an export works on them, in a directory of its own that
  only this user can read. It is removed at the end, and after a crash by the next process. In `deploy/`,
  it is in memory. `storage/workdir.py`
- **On the way**: TLS is the task of the reverse proxy. In production, NeurOptra insists on an `https://`
  address and tells browsers to use nothing else (HSTS).
- **Not encrypted by NeurOptra**: the database. It has names, identifiers and notes of cases, plans,
  comments and email addresses as readable text.

### Uploads

- Number, size and total of the files are limited, also for the pieces they come in, and each piece has a
  checksum. The storage of an account is checked when an upload is announced and again for every piece
  that arrives. Pieces are encrypted when they arrive. `services/uploads.py`
- ZIP archives are unpacked with limits for size, number, nesting and compression. Links, overlapping entries
  and passwords are refused. Names from outside are cleaned, so that none can lead out of its directory. Many
  small archives in one upload are judged together, like one large archive. `imaging/archive.py`,
  `storage/names.py`
- What a file announces is checked before memory is reserved for it. A DICOM series is measured by its headers
  before an image is decoded and refused above `NEUROPTRA_MAX_VOLUME_MB`, NIfTI and NRRD files before they are
  unpacked, with at most four bytes for a voxel. The number of images that a DICOM file announces is compared
  with its length first. A compressed image, also of a segmentation, must have the size that its header
  announces, and a file may not hold more images than it says. The masks of one file may number 1,000 and take 3 GiB together. The list of data
  files in an NRRD header is followed file by file and may not name a file twice.
  `imaging/dicom_headers.py`, `imaging/dicom_pixels.py`, `imaging/masks.py`, `imaging/nifti.py`,
  `imaging/nrrdfile.py`
- A damaged file, or one object that cannot be stored, costs only itself. The report lists it with the reason, and
  the rest of the upload is imported. `jobs/handlers/ingest.py`
- Compressed requests are unpacked piece by piece and refused as soon as they get too large.
  `middleware.py`
- **De-identification** is on by default, and an institution can enforce it. In DICOM files, only
  attributes from a list of technical ones stay; everything else, also what is private or unknown, goes.
  Descriptions are reduced to technical words, and the unique numbers are replaced. Free text in NIfTI and
  NRRD headers is removed. The names of the files are replaced as soon as the import has used them or the upload
  is given up. The stored original is the cleaned file. Text that is burned into the image and
  **the face in a thin scan of the head stay**; the import warns about both where it can.
  `imaging/dicom_deid.py`, `imaging/nifti.py`

### Audit trail

- Recorded are signing in and failures, changes of accounts, members and rules, opening a case, uploads,
  changes, shares, exports and deletions, with person, time and network address. An entry is written
  together with the change it describes, so that neither exists without the other.
- Entries have identifiers and numbers, but no names of patients and no names of files. Those about sharing
  also have the email address of the person. All of them remain when a case is deleted.
- Each entry is signed together with the one before it, and the end is signed as well. So changed,
  removed, inserted and cut off entries are noticed. The database itself refuses to change or delete
  entries. `audit.py`, `migrations/`
- Administrators read, filter, verify and download the entries of their institution.
  `neuroptra verify-audit` checks all of them.

### In the browser

- A strict Content Security Policy: only scripts with a code that is new for every page, nothing from
  other servers, no frames, no plug-ins. `frontend/src/proxy.ts`, `frontend/next.config.ts`; for the API
  `middleware.py`
- Images and models are never written to the storage of the browser, and answers with data of a case
  forbid to keep them (`no-store`). What stays are settings of the display and the numbers of unfinished
  uploads. `frontend/src/lib/api/client.ts`
- A page that is not used announces the end of the session. Signing out in one tab signs out all tabs.

### The server

- **It refuses to start unsafely** in production: without keys, with weak or known ones, without
  PostgreSQL, without `https://`. `config.py`
- Logs have no names of patients or files, no search terms and no codes. Unexpected errors show a number
  and nothing else. `logs.py`
- Tables for spreadsheets are written so that no cell is taken for a formula. `services/tables.py`
- All packages are fixed to a version with a checksum: `backend/requirements.lock`,
  `frontend/package-lock.json`.
- In `deploy/`: no program runs as root except the first process of nginx; the file systems are read-only;
  no container has more rights than nginx needs to start; only nginx can be reached; the database, the
  queue and the workers have no way to the internet; and the program cannot change the tables of its
  database.

## Tests

They run with `python3 -m pytest tests/platform` in `backend/`, against SQLite or, with
`NEUROPTRA_TEST_DATABASE_URL`, against PostgreSQL, and in the CI against both.

| File in `backend/tests/platform/` | What it checks |
|---|---|
| `test_access.py` | Takes the list of all addresses from the application and tries each one as a stranger, as the administrator of another and of the same institution, and without signing in. Expired shares, viewers, the role `viewer`. A new address without a check stops the test and the server |
| `test_accounts.py` | Registration, links, passwords, no hints about accounts in answer, work or time, cookies, rotation, CSRF, idle and absolute end, locks, second factor, recovery codes, password reset |
| `test_institutions.py` | Joining by invitation only, administrators, the last administrator, rules for sharing, second factor and de-identification, retention |
| `test_review_security.py` | What a review found: cases of active colleagues, moving an account with a second factor, floods of invitations, unconfirmed addresses, the password at the setup of the second factor, the storage limit while bytes arrive, registration by invitation only |
| `test_followup_access.py` | What a second review found: archived cases on every address, the storage period after joining an institution, models that were deleted, finding out accounts by sharing, copies made while the case changes |
| `test_followup_plans.py` | The same for models and plans: corrections and deletions that meet the work of somebody else, the storage limit for models and plans, also when many are sent at once, comparisons of surfaces that take too long |
| `test_collaboration.py` | Sharing, changing and ending access, comments |
| `test_audit.py` | Ten ways to tamper with the trail, the triggers of the database, many writers at once, what is recorded and what is not |
| `test_storage.py` | Encryption: every kind of tampering, moving files between cases, destroyed keys, replacing the master key, nothing readable on the disk. Names that try to leave the directory, work directories after a crash. Local files and a simulated S3 |
| `test_uploads.py` | Limits, checksums, pieces of other uploads, encryption on arrival, expiry, no decrypted files after an import |
| `test_cases_api.py` | Deleting destroys everything, also after an interruption |
| `test_http.py` | Security headers on every answer, body limits, compressed bodies that expand, unusual characters, errors and logs that reveal nothing |
| `test_exports_api.py`, `test_reports.py` | Formulas in tables, what may be exported |
| `test_jobs.py` | Crashes, repeated and lost jobs, jobs of a case that is deleted |
| `test_config.py`, `test_cli.py` | Unsafe settings are refused, by the real programs as well; secrets do not appear in messages |
| `test_mailer.py` | Encrypted connection to the mail server and the check of its certificate |
| `test_migrations.py` | The protection of the audit trail in the database itself |

| Elsewhere | What it checks |
|---|---|
| `backend/tests/imaging/test_deidentification.py` | Plants names, dates and numbers in DICOM and NIfTI files and searches every byte of the result for them |
| `backend/tests/imaging/test_ingest_files.py` | ZIP archives: names that try to leave the directory, links, passwords, overlapping entries, and contents that expand without end |
| `backend/tests/imaging/test_followup_dicomread_library.py`, `test_followup_segfiles_library.py` | DICOM images, segmentations and NRRD files that announce or hold more than they should, damaged files, values that cannot be stored |
| `backend/tests/imaging/test_followup_surffiles_library.py` | Surface and tract files that announce more than they hold or more than a worker can take, that point outside of their own data, or that are made to take very long; damaged files, deeply nested JSON, points that are no numbers, compressed GLTF; names in the cleaned copies |
| `backend/tests/imaging/test_followup_names_library.py`, `backend/tests/platform/test_followup_names.py` | Names of files in reports and records, signs that control a screen, very long texts in files, one bad file among good ones, the storage limit of imports |
| `frontend/e2e/session.spec.cjs` | The end of an unused session, signing out in all tabs, links that try to lead to another website |
| `frontend/e2e/accounts.spec.cjs`, `admin.spec.cjs`, `sharing.spec.cjs` | Accounts, second factor, rules of the institution and sharing in a real browser |
| `frontend/e2e/pages.spec.cjs` | The Content Security Policy of every page |

Tried once by hand with the containers in `deploy/`: TLS versions, names and headers of the proxy, forged
addresses of visitors, many sign-ins at once, the rights of the database user, the networks and the memory
of each container, and that logs contain no codes and no names.

## Known gaps

1. **No independent review and no penetration test.** Before patient data is stored, have both done.
2. **Files are read by large libraries** (for DICOM, compressed images, NIfTI, the headers of tract files) in
   the process of the worker, which has the master key and access to the database. A fault in one of them could let a
   prepared file do harm. The containers keep it away from the internet and from the rest of the server,
   but not from the other cases. A process of its own without keys for this step would be better.
3. **Registration is open by default.** A new account sees nothing of others, but can use up storage
   (`NEUROPTRA_STORAGE_QUOTA_GB` per account, which also holds for surfaces, masks and plans) and computing
   time. `NEUROPTRA_REGISTRATION=invitation` limits it to people who were invited by an institution;
   `neuroptra create-admin` then makes the first administrator of each institution.
4. **No fair share of the workers.** One person can start many jobs, and others wait. Signed-in people
   have no limit for the number of requests.
5. **The keys are in the environment** of the API and the workers. Key management services and hardware
   modules are not supported.
6. **No single sign-on** (SAML, OpenID Connect) and no security keys or passkeys. There is no email about
   a sign-in from a new device.
7. **Whoever has the secret key and the rights of the owner of the database can write a new audit trail**
   that looks right. Download it regularly (administration, audit log) and keep the file somewhere else.
8. **The trail does not say which images somebody looked at**, only that they opened the case, at most
   once in 15 minutes for each person and case. Lists and previews are not recorded.
9. **Names of files are stored if the removal of identifying fields is turned off**, in the record of the upload
   and, for files that could not be imported, in its report. They can contain the name of a patient. With the
   removal, the report names no files, and the names in the record are replaced (`file_0001.nii`) as soon as the
   import has used the files or the upload is given up; until then they are needed to continue an interrupted
   upload. What people type stays as it is: names of cases, notes, comments.
10. The policy for scripts is strict, the one for styles is not (`'unsafe-inline'`), because the pages set
    colors and positions that way.
11. Uploaded files are not searched for viruses. They are never run, but the original can be downloaded
    again.
12. Nobody is told automatically about weaknesses found in the packages. To ask for them, run `npm audit`
    in `frontend/` and `pip-audit --disable-pip --require-hashes -r requirements.lock` in `backend/`. On
    January 1, 2027, the first found none; the second found one without a correction so far
    (CVE-2026-137940), in a function of Pillow that NeurOptra does not use.
13. Accounts can be turned off by an administrator, but not deleted. For an account without an institution
    there is no command yet, only `UPDATE users SET disabled_at = now() WHERE email = '...'` in the
    database. It ends all sessions of the account at once.
14. The container images are not signed, and there is no list of their contents (SBOM).

## What a deployment must add

NeurOptra cannot do these things itself. `docs/DEPLOYMENT.md` has the details and a
[list to go through](DEPLOYMENT.md#before-people-use-it).

- **TLS** with a valid certificate in front of it, and limits for requests that need no account. The
  configuration in `deploy/nginx` has both.
- **Encrypted disks** for the database and the swap space, and **encrypted backups** of the database.
- **A safe place for the master key**, apart from the server and the backups.
- **Backups** that are tried, kept for a limited time, and copied to where the server cannot delete them.
- **A network** in which only the people who need it reach the server, and nobody reaches the database,
  the queue or the API directly.
- **Updates** of the operating system and the images, and somebody who watches for them. A server that was set up
  with `deploy/install.sh` builds the images again every week, and takes new versions of NeurOptra by itself.
- **Protection of the place that updates come from.** With these automatic updates, whoever can write to the branch on
  GitHub can run any program on the server and read all data of its patients. Protect every account that may do that
  with a second factor. Protect the branch with a rule (at GitHub: Settings, Rules) that forbids force pushes and
  demands that the tests have passed. Remove access that nobody needs, also of other services that are connected to
  the repository. If that is not enough for your institution, switch the automatic updates off and read the changes
  before you run `neuroptra update`.
- **Monitoring** of the state, the logs and `neuroptra verify-audit`, with a person who gets the messages.
- **Rules**: who becomes an administrator, second factor for everybody, sharing, retention, what happens
  when somebody leaves or a device is lost.
- **A decision by your institution** about which data may be stored and on which legal basis, with a
  review of the security, and of the privacy where the law demands it.

## Reporting a weakness

Do not open a public issue and do not include data of patients. If the repository offers "Report a
vulnerability" on its security page, use it; otherwise write to the owner of the repository. Say what you
did, what happened, and which version you used.
