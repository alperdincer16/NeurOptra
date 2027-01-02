# Deployment

How to run NeurOptra for other people: on a server of its own with one command, step by step with Docker
Compose, or with a PostgreSQL, Redis and reverse proxy of your own. `docs/DEVELOPER.md` is about working on the code. `docs/SECURITY.md` says what
NeurOptra protects, what it does not, and what you have to add.

> NeurOptra is for research and education. It is not a medical device and has not been clinically
> validated. No compliance with HIPAA, GDPR or any other regulation has been established, and a server
> that is set up as described here does not establish it either. Your institution decides whether images
> of patients may be stored on it.

## Contents

- [What runs](#what-runs)
- [Requirements and size](#requirements-and-size)
- [Environments](#environments)
- [Development](#development)
- [A server in one command](#a-server-in-one-command)
- [Production with Docker Compose](#production-with-docker-compose)
- [Production without containers](#production-without-containers)
- [Settings](#settings)
- [Keys](#keys)
- [Database](#database)
- [People and institutions](#people-and-institutions)
- [Email](#email)
- [File storage](#file-storage)
- [Background jobs and trained models](#background-jobs-and-trained-models)
- [Reverse proxy](#reverse-proxy)
- [Backup and recovery](#backup-and-recovery)
- [Retention and deletion](#retention-and-deletion)
- [Upgrades](#upgrades)
- [Monitoring and logs](#monitoring-and-logs)
- [Closed networks](#closed-networks)
- [Before people use it](#before-people-use-it)
- [What was tested](#what-was-tested)

## What runs

| Part | What it does | Needs |
|---|---|---|
| Reverse proxy (nginx) | The only part that visitors reach. Ends TLS, sends `/api/` to the API and everything else to the web application, slows down programs that try passwords | |
| Web application (Next.js) | Delivers the pages. Knows no patient data: the browser asks the API for it | |
| API (FastAPI) | Everything under `/api`. Also sends mail and cleans up once an hour | PostgreSQL, Redis, file storage, mail server |
| Workers (Celery) | Import, registration, segmentation, models | PostgreSQL, Redis, file storage |
| PostgreSQL 16 | Accounts, cases, plans, comments, the audit trail and the encrypted keys of the cases | |
| Redis | The numbers of the jobs that wait for a worker, nothing else | |
| File storage | Images, masks and models, each encrypted with the key of its case: a directory or an S3-compatible bucket | |

The browser must see pages and API under one address, because the session cookie is only sent back to the
site that set it.

## Requirements and size

- A Linux server with x86-64 processors. The packages also exist for ARM64, which was not tested.
- Docker Engine with the Compose plugin. Tested with Docker 29.10 and Compose 5.8; `start_interval` in the
  Compose file needs Docker 25 or newer. Without containers: Python 3.13, Node.js 24, PostgreSQL 16, Redis
  7 or 8, and nginx 1.25.1 or newer.
- A name in your DNS, a certificate for it, and a mail server.
- Encrypted disks. Files of cases are encrypted by NeurOptra, but the database holds the names and notes
  of cases as readable text. Turn swapping off (`sudo swapoff --all`, and a `#` in front of the line with `swap` in
  `/etc/fstab`), or encrypt the swap space as well.
- A correct clock (NTP). The codes of authenticator apps depend on it.

**Processors.** One job uses one to several cores for seconds to minutes. Give the workers as many cores
as jobs may run at the same time, and leave two for everything else.

**Memory.** Everything together needs about 1 GB at rest. Jobs need far more. Measured with containers on
four busy cores, so the times are longer than on a free machine:

| Job | Memory of the worker | Time |
|---|---|---|
| Nothing, two processes | 0.4 to 0.6 GB | |
| Cranial demonstration case: 5 series, 13 structures with models | 1.0 GB | 65 s |
| Import of a head CT, 512 × 512 × 600 voxels, 315 MB | 2.3 GB, of which 0.5 GB decrypted files | 42 s |
| Eight structures with models from this CT | 4.1 GB | 14 min |
| Arteries from an MR angiogram, 652 × 768 × 168 voxels | 1.9 GB | 1 min |
| Rigid registration of an MRI with this CT | 3.3 GB | 33 s |
| Deformable registration of the same images | 2.2 GB while it ran | Stopped after 10 min, not finished |

Plan with twelve times the size of the uncompressed image for each job that runs at the same time. The CT
above has 300 MB, so two of these jobs need about 8 GB. On top of that, the import of a segmentation file needs
about one byte for every voxel and structure, at most 3 GiB for one file. `NEUROPTRA_MAX_VOLUME_MB` refuses larger
images, DICOM series before they are decoded, NIfTI and NRRD files before they are unpacked (a mask that was
saved with 32 or 64 bits for each voxel counts with four bytes, and the message advises 8 or 16 bits);
its default of 2048 is more than the default `WORKER_MEMORY` of 16 GB can process. Set it to the memory of
the workers, divided by twelve times the number of worker processes: 680 for 16 GB and two processes. A
job that needs more than there is gets stopped, is tried once more, and then fails with an explanation.
Some work runs in the API and not in a worker. A mask from a surface takes about two bytes for every voxel of
the image, about four if the surface came from an estimated mask, and about 8 more for every voxel of the box
around the structure while it is checked. A mask that is saved after editing is checked the same way. For the
CT above, that is 0.3 to 0.6 GB for a small structure and about 1 GB for one whose box fills half of the image.
A download of this CT as NIfTI or NRRD takes about 1 GB, and an export of masks at least one byte for every
voxel and mask.

**Disk.** NeurOptra keeps the uploaded files and the converted images, both compressed. Together they
needed 330 MB for the CT above, about as much as the uncompressed image. The demonstration case with 13
structures and their models needs 50 MB. The database had 10 MB with 6 cases. Backups need the same space
again, on another machine.

## Environments

`NEUROPTRA_ENV` decides how strict the server is:

| | `development` | `test` | `production` |
|---|---|---|---|
| Used for | Working on the code | The automated tests | Everything that other people use, a trial installation included |
| Keys | Made once and kept in `backend/var` | The same | Must be set. Placeholders, short keys and the development keys are refused |
| Database | SQLite, unless set | The same | PostgreSQL, updated only by the command `migrate` |
| Address | `http://localhost:3000` | Any | `https://` only |
| Session cookie | Also without encryption | Encrypted connections only | Encrypted connections only |
| Mail without a mail server | Shown at `/api/dev/outbox` | Shown at `/api/dev/outbox` | Not possible |
| Description of the API at `/api/openapi.json` | Yes | Yes | No |

With `production`, the server does not start as long as something is missing, and lists all problems at
once.

Run a trial installation with `production` as well, on a machine of its own with its own keys, database,
storage and mail account. Never copy data of the production installation to it. For trying things out
there are the demonstration cases and the public collections in `backend/scripts/fetch_public_data.py`.

## Development

One terminal for the API and one for the web application. No configuration is needed.

```bash
cd backend
python3 -m venv .venv && . .venv/bin/activate
pip install -e ".[dev]"
python3 -m neuroptra.cli migrate
python3 -m uvicorn neuroptra.main:app --port 8000 --timeout-keep-alive 75 --reload
```

```bash
cd frontend
npm ci
npm run dev
```

Open http://localhost:3000. Mail is not sent; the pages link to the messages. Everything is in
`backend/var`: the keys, the database and the encrypted files. Delete the directory to start again from
nothing.

To run what production runs, with PostgreSQL, Redis and a separate worker, copy `.env.example` to `.env`
and set

```bash
NEUROPTRA_DATABASE_URL=postgresql://neuroptra:password@localhost:5432/neuroptra
NEUROPTRA_JOB_BACKEND=celery
NEUROPTRA_REDIS_URL=redis://localhost:6379/0
```

and start the worker in a third terminal, in `backend/`, with `pip install -e ".[dev,worker]"`:

```bash
python3 -m celery -A neuroptra.jobs.worker worker --without-heartbeat --without-gossip --without-mingle --concurrency 2
```

## A server in one command

`deploy/install.sh` turns an empty server into an installation: it installs Docker, builds and starts NeurOptra,
gets a certificate, creates the first administrator, and sets up updates and a backup every night. It uses the same
files as the next section, which explains them step by step.

**You need**

- A server of its own with Ubuntu 22.04, 24.04 or 26.04 or Debian 12 or 13 and access as root: 4 or more processor
  cores, 16 GB of memory (8 are enough for smaller images), 100 GB of disk. Take the plain system, without a
  panel such as cPanel or Plesk and without a prepared website, because these use the ports 80 and 443. Ordinary
  web hosting cannot run NeurOptra, and neither can a server that is itself a container (OpenVZ, LXC).
- A name in your DNS, such as `neuroptra.example.org`: an A record with the IPv4 address of the server, and no
  AAAA record. If your DNS provider offers a proxy of its own (at Cloudflare the orange cloud), switch it off for
  this name ("DNS only"): it would read everything, and all visitors would seem to have one address.
- The ports 80 and 443 open in the firewall of the provider.
- For invitations and forgotten passwords a mail server. The one for the mailboxes of your domain is enough. It can
  be added later.

**Install.** Open a terminal on your computer (Windows: PowerShell, macOS: Terminal) and sign in on the server with
`ssh root@203.0.113.5`, with the address, the user name and the password or key from your provider. The password stays
invisible while you type it. On Debian, first enter `apt update && apt install -y curl sudo`. Then:

```bash
curl -fsSLO https://raw.githubusercontent.com/alperdincer16/NeurOptra/main/deploy/install.sh
sudo bash install.sh
```

It asks for the name, the first administrator and the mail server, and then works for 10 to 20 minutes. Run it again
if it was interrupted, or to add the mail server later. Keys, settings and data that are there stay as they are.

The certificate comes from Let's Encrypt and is renewed by itself. A server that cannot be reached from the internet
needs one of your own: add `--certificate DIRECTORY` to the command, with the directory that holds `fullchain.pem` and
`privkey.pem`. When you have a newer one, run the script again with this option, or put the two files into
`/opt/neuroptra/deploy/tls` and enter `sudo neuroptra restart`.

**Then save the two keys.** Without `NEUROPTRA_MASTER_KEY` no image can ever be read again, not even from a backup.
This shows them; keep them outside of the server, for example in a password manager:

```bash
sudo grep _KEY= /opt/neuroptra/deploy/.env
```

Sign in, and go through [Before people use it](#before-people-use-it).

**Looking after it.** The command `neuroptra` belongs to the server:

| Command | What it does |
|---|---|
| `sudo neuroptra` | Shows the version, whether everything works, the certificate, the last update and the last backup. It ends with status 1 if something is wrong |
| `sudo neuroptra update` | Installs the newest version now, if its tests on GitHub have passed |
| `sudo neuroptra backup` | Makes a backup now |
| `sudo neuroptra restore DIRECTORY` | Replaces all data by those of a backup, see [Restoring](#restoring) |
| `sudo neuroptra restart` | Takes over a change in `/opt/neuroptra/deploy/.env`, or a new certificate of your own in `/opt/neuroptra/deploy/tls`, and starts what does not run |
| `sudo neuroptra certificate` | Tries again to get a certificate, and says why it does not work |
| `sudo neuroptra logs api` | What a service has written: `api`, `worker`, `web`, `nginx`, `db`, `redis` or `migrate` |
| `sudo neuroptra check-config` and so on | Everything else goes to the command line of NeurOptra, as `docker compose exec api neuroptra` does |

**Updates come by themselves.** Every ten minutes the server looks at the branch `main` on GitHub (`UPDATE_BRANCH`).
A new version is installed once its tests on GitHub have passed, or after 15 minutes if GitHub runs none. It is
built while the earlier one goes on running; then the services change, which people notice for about half a minute.
What they have not saved yet stays in the window and is saved afterwards. If the version changes the tables of the
database, a backup is made first. If it does not start, the earlier one runs again, with the data as they were, and
the new one is not tried a second time. One that cannot be built is tried again after six hours, because a server
that did not answer can be the reason. In the night to Sunday the images are built again with the corrections of the
systems below them. If there is a newer Docker, it is installed then, and NeurOptra does not answer for about a
minute.

**So whoever can write to that branch decides what runs on your server.** Protect your account on GitHub with a
second factor, and the branch with a rule, see [docs/SECURITY.md](SECURITY.md#what-a-deployment-must-add). To
install updates only by hand:

```bash
sudo systemctl disable --now neuroptra-update.timer
```

Do this only when the certificate is there, because the same timer repeats the attempts to get it.

To install them at another time, such as four in the morning, enter the three lines `[Timer]`, `OnCalendar=` and
`OnCalendar=04:00` in the editor that this command opens, between the two comments at the top. The time is the one of
the server, mostly UTC; `sudo timedatectl set-timezone America/New_York` changes that, also for the backup:

```bash
sudo systemctl edit neuroptra-update.timer
```

**The operating system** is not part of this. Ubuntu installs its security corrections by itself; on Debian, install
the package `unattended-upgrades`. Some of them need a restart of the server. `sudo neuroptra` says so, and everything
starts again by itself after `sudo reboot`.

**Backups** are made every night at about 2:15, go to `/var/backups/neuroptra` and are kept for 14 days. They lie on
the same server, so copy them to another place as well. Each of these directories is complete by itself, and this
command, entered on your computer, copies one of them:

```bash
scp -r root@203.0.113.5:/var/backups/neuroptra/2026-12-28T032257Z .
```

`BACKUP_DIRECTORY`, `BACKUP_KEEP_DAYS` and `BACKUP_RECIPIENT` in `.env` change where they go, how long they stay and
whether they are encrypted, see [Making backups](#making-backups). `sudo journalctl -u neuroptra-backup` shows what
the last ones did.

**When something does not work**

| What you see | What to do |
|---|---|
| `sudo neuroptra` says that a service does not work | `sudo neuroptra restart` starts what does not run, or shows the reason |
| The browser says that the connection is not secure, or refuses it | `sudo neuroptra certificate` names the reason. Mostly the name does not lead to this server yet, or the firewall of the provider does not let port 80 through. Let's Encrypt allows five failed attempts per hour; the server tries every 20 minutes. It also gives no more than five certificates in a week for the same name, which matters only if you set up the server again and again. If the command finds nothing wrong, the firewall of the provider blocks the port 443. If the browser speaks of too many redirects, a proxy of the DNS provider stands in front; switch it off |
| The name was wrong, or you want another one | The new name needs an A record of its own first. `sudo nano /opt/neuroptra/deploy/.env` opens the settings. Change `SERVER_NAME`, save with Ctrl+O and Enter, leave with Ctrl+X. Then `sudo neuroptra restart` and `sudo neuroptra certificate` |
| `another program uses the ports 80 or 443` | The server came with a web server or a panel. Take one with the plain system |
| A new version does not arrive | `sudo neuroptra` and `sudo neuroptra update` say why. `sudo journalctl -u neuroptra-update` has the details |
| An import stops, and the message speaks of memory | The image is too large for this server, see [Requirements and size](#requirements-and-size) |
| No mail arrives | `sudo neuroptra test-email you@example.org` says why. Some providers block the port 25 or all mail; ask for 587 |
| Somebody has forgotten the password | With a mail server: **Forgot password?** on the sign-in page. Without one: `sudo neuroptra reset-password person@example.org` |

**If the repository is private**, the server needs a key that can only read it. Nobody can ask GitHub for the tests
of a private repository without an account, so new versions are then installed without waiting for them.

```bash
sudo ssh-keygen -t ed25519 -N "" -f /root/.ssh/id_ed25519
sudo cat /root/.ssh/id_ed25519.pub                    # add it at GitHub: Settings, Deploy keys, without write access
sudo git -C /opt/neuroptra remote set-url origin git@github.com:alperdincer16/NeurOptra.git
sudo git -C /opt/neuroptra fetch                      # asks once whether you trust the address
```

To install from a private repository, copy `install.sh` to the server, set up the key in the same way, and add
`--repository git@github.com:alperdincer16/NeurOptra.git`.

## Production with Docker Compose

`deploy/` has everything for one server: the two images, PostgreSQL, Redis and nginx. Work in that
directory; Compose finds its files there.

**1. Configure.** `deploy/.env` holds the keys and passwords. It is not part of the repository.

```bash
cd deploy
cp .env.example .env && chmod 600 .env
openssl rand -base64 48      # NEUROPTRA_SECRET_KEY
openssl rand -base64 32      # NEUROPTRA_MASTER_KEY
openssl rand -hex 24         # DATABASE_PASSWORD, and another one for REDIS_PASSWORD
```

Enter these, the name of the server and the mail server into `.env`. The comments in the file explain
every line. **Copy the two keys to a safe place that is neither this server nor its backup** (see
[Keys](#keys)).

**2. Choose the certificate.** One of these:

- `CERTIFICATE=automatic` in `.env`: nginx gets one from Let's Encrypt and renews it by itself. The name has to lead
  to this server, and port 80 has to be reachable from the internet, because Let's Encrypt asks there. With it you
  accept the terms of Let's Encrypt, and the name becomes part of public lists. `ACME_DIRECTORY` names another
  service that speaks the same protocol (ACME), for example one in your network.
- Your own: `fullchain.pem` (with the intermediate certificates) and `privkey.pem` in a directory `deploy/tls`.
  `TLS_DIRECTORY` names another one.

**3. Build and start.**

```bash
docker compose build --pull
docker compose up -d --wait
```

The first start creates the database and its tables. The images contain no keys and can be built on
another machine.

**4. Create the first administrator** and check the installation:

```bash
docker compose exec api neuroptra create-admin --email chief@example.org --name "Clara Chief" --institution "Example Hospital"
docker compose exec api neuroptra check-config
docker compose exec api neuroptra test-email chief@example.org
```

**5. Set up backups** before anybody works with it, see [Backup and recovery](#backup-and-recovery).

Good to know:

- Only nginx is reachable from outside, on the ports 80 and 443. Docker opens them past the rules of `ufw`
  and similar programs; use `LISTEN_ADDRESS`, a firewall in front of the server or the chain `DOCKER-USER`
  to limit who can reach them.
- nginx listens on IPv4 only. With IPv6 in front of Docker's address translation, all visitors would share
  one address and lock each other out.
- The database, Redis and the workers have no connection to the internet. The API can reach the mail
  server.
- Decrypted images are only kept in memory (`WORK_SIZE`). They count toward `WORKER_MEMORY`.
- The program may read and write rows of the database, but not change its tables. Only the short-lived
  service `migrate` can do that. So the API cannot switch off the protection of the audit trail.
- A new certificate of your own is used after `docker compose exec nginx nginx -s reload`. An automatic one needs
  nothing.
- A change in `.env` needs `docker compose up -d`, which replaces only what is affected.
- More capacity on the same server: `WORKER_PROCESSES`, or
  `docker compose up -d --scale worker=2 --scale api=2`.
- Put your own additions into `docker-compose.override.yml`; Compose reads it by itself.
- Redis warns in its log about `vm.overcommit_memory`. `sysctl vm.overcommit_memory=1` on the server ends
  it.

## Production without containers

The same parts, installed by hand. This follows the images in `deploy/`; look there for every detail.

**1. PostgreSQL.** One role owns the tables, the other one is for the program:

```sql
CREATE ROLE neuroptra_owner LOGIN PASSWORD '...';
CREATE ROLE neuroptra LOGIN PASSWORD '...';
CREATE DATABASE neuroptra OWNER neuroptra_owner;
REVOKE ALL ON DATABASE neuroptra FROM PUBLIC;
GRANT CONNECT ON DATABASE neuroptra TO neuroptra;
\connect neuroptra
GRANT USAGE ON SCHEMA public TO neuroptra;
ALTER DEFAULT PRIVILEGES FOR ROLE neuroptra_owner IN SCHEMA public
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO neuroptra;
```

**2. Redis** with a password, reachable only from the servers of NeurOptra.

**3. The API and the workers** under a system user of their own:

```bash
useradd --system --home-dir /var/lib/neuroptra --create-home neuroptra
install -d -m 0700 -o neuroptra -g neuroptra /var/lib/neuroptra/storage
python3.13 -m venv /opt/neuroptra/venv
cd backend
/opt/neuroptra/venv/bin/pip install --require-hashes -r requirements.lock
/opt/neuroptra/venv/bin/pip install --no-deps .
```

`requirements.lock` has the exact versions that were tested, with checksums. Write the settings to
`/etc/neuroptra/neuroptra.env`, readable for administrators only:

```bash
NEUROPTRA_ENV=production
NEUROPTRA_SECRET_KEY=...
NEUROPTRA_MASTER_KEY=...
NEUROPTRA_PUBLIC_URL=https://plan.example.org
NEUROPTRA_DATABASE_URL=postgresql://neuroptra:...@localhost:5432/neuroptra
NEUROPTRA_JOB_BACKEND=celery
NEUROPTRA_REDIS_URL=redis://:...@localhost:6379/0
NEUROPTRA_STORAGE_DIR=/var/lib/neuroptra/storage
NEUROPTRA_WORK_DIR=/run/neuroptra-work
NEUROPTRA_TRUSTED_PROXIES=127.0.0.1
NEUROPTRA_SMTP_HOST=...
```

`/run/neuroptra-work` keeps decrypted files, so it should be memory. In `/etc/fstab`:

```
tmpfs /run/neuroptra-work tmpfs uid=neuroptra,gid=neuroptra,mode=0700,size=8g 0 0
```

Create the tables as their owner, and again after every upgrade:

```bash
set -a; . /etc/neuroptra/neuroptra.env; set +a
NEUROPTRA_DATABASE_URL=postgresql://neuroptra_owner:...@localhost:5432/neuroptra /opt/neuroptra/venv/bin/neuroptra migrate
/opt/neuroptra/venv/bin/neuroptra check-config
```

**4. Services.** For the API, `/etc/systemd/system/neuroptra-api.service`:

```ini
[Unit]
Description=NeurOptra API
Wants=network-online.target
After=network-online.target postgresql.service redis-server.service

[Service]
User=neuroptra
UMask=0077
EnvironmentFile=/etc/neuroptra/neuroptra.env
Environment=MALLOC_ARENA_MAX=2 MALLOC_MMAP_THRESHOLD_=1048576 MALLOC_TRIM_THRESHOLD_=67108864
WorkingDirectory=/var/lib/neuroptra
ExecStart=/opt/neuroptra/venv/bin/uvicorn neuroptra.main:app --host 127.0.0.1 --port 8000 --workers 2 \
    --no-server-header --no-proxy-headers --timeout-worker-healthcheck 120 --timeout-keep-alive 75 \
    --timeout-graceful-shutdown 20
Restart=on-failure
TimeoutStopSec=45
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
ReadWritePaths=/var/lib/neuroptra /run/neuroptra-work

[Install]
WantedBy=multi-user.target
```

The line with `MALLOC` belongs to both services: with it, a process gives the memory of large images back to the
server. The worker is the same with these lines. `KillMode=mixed` lets a running job finish when the service
stops. Without the three options that begin with `--without`, a worker never ends if Redis was stopped before it:

```ini
ExecStart=/opt/neuroptra/venv/bin/celery -A neuroptra.jobs.worker worker --without-heartbeat --without-gossip --without-mingle --concurrency 2
TimeoutStopSec=300
KillMode=mixed
MemoryMax=16G
```

**5. The web application** is built once and then needs only Node.js. `/opt/neuroptra/web` has to be
empty, also for an upgrade:

```bash
cd frontend
npm ci
NEXT_OUTPUT=standalone npm run build
cp -r .next/standalone/. /opt/neuroptra/web/
cp -r .next/static /opt/neuroptra/web/.next/
cp -r public /opt/neuroptra/web/
```

Its service runs `/usr/bin/node server.js` in `/opt/neuroptra/web` with `Environment=NODE_ENV=production
HOSTNAME=127.0.0.1 PORT=3000 KEEP_ALIVE_TIMEOUT=75000`.

**6. nginx.** The configuration for the containers works here, too, with its logs in files. A service of
systemd cannot open `/dev/stdout`:

```bash
sed -e 's|${SERVER_NAME}|plan.example.org|g' -e 's|${PUBLIC_URL}|https://plan.example.org|g' \
    -e 's|/dev/stdout|/var/log/nginx/access.log|' -e 's|/dev/stderr|/var/log/nginx/error.log|' \
    deploy/nginx/neuroptra.conf.template > /etc/nginx/conf.d/neuroptra.conf
```

Add `/etc/nginx/conf.d/neuroptra-upstreams.conf`:

```nginx
upstream neuroptra_api { server 127.0.0.1:8000; keepalive 32; }
upstream neuroptra_web { server 127.0.0.1:3000; keepalive 32; }
```

The template takes two files from a directory of its own: where the certificate comes from, and what that needs.
For your own certificate in `/etc/nginx/tls`:

```bash
install -d /etc/nginx/conf.d/certificate
cp deploy/nginx/certificate-own/server.conf.template /etc/nginx/conf.d/certificate/server.conf
```

For an automatic one, use `deploy/nginx/certificate-automatic` in the same way with both of its files. That needs
the ACME module of nginx (`load_module modules/ngx_http_acme_module.so;`), and `${ACME_DIRECTORY}` has to be replaced.

For visitors with IPv6, repeat every `listen` line with `[::]:` in front of the port. Remove the server that nginx
has set up for port 80 itself.

## Settings

The API and the workers read their settings from environment variables that start with `NEUROPTRA_`. In
development they can also be in a file `.env` in the repository; real variables win over it.
`NEUROPTRA_ENV_FILE` names another file, and empty means none. `.env.example` lists all settings with a
longer explanation.

- API and workers need the same settings.
- **A misspelled name is ignored without a message.** Check the result with `neuroptra check-config`.
- In `deploy/.env`, everything below can be set except `NEUROPTRA_ENV`, `_DATABASE_URL`, `_JOB_BACKEND`,
  `_REDIS_URL`, `_STORAGE_DIR`, `_WORK_DIR` and `_TRUSTED_PROXIES`, which `docker-compose.yml` sets
  itself. It has a few more for the containers: `SERVER_NAME`, passwords, ports, certificate, processes
  and memory, all explained in `deploy/.env.example`.

### Required in production

| Setting | Default | Meaning |
|---|---|---|
| `NEUROPTRA_ENV` | `development` | `development`, `test` or `production`. See [Environments](#environments) |
| `NEUROPTRA_SECRET_KEY` |  | Signs the audit trail and protects sessions and forms. At least 32 random characters |
| `NEUROPTRA_MASTER_KEY` |  | Encrypts the keys of all cases. 32 random bytes in base64 |
| `NEUROPTRA_PUBLIC_URL` |  | The address people open. Production needs `https://`. Links in emails start with it |
| `NEUROPTRA_DATABASE_URL` |  | `postgresql://user:password@host:5432/name`. SQLite is for development only. Special characters in the password have to be percent-encoded |
| `NEUROPTRA_STORAGE_DIR` |  | Directory for the encrypted files, on a persistent volume that API and workers share. Not needed with S3 |

### Earlier keys

| Setting | Default | Meaning |
|---|---|---|
| `NEUROPTRA_SECRET_KEY_PREVIOUS` |  | Comma-separated. Keep them for as long as the audit entries they signed have to be verified |
| `NEUROPTRA_MASTER_KEY_PREVIOUS` |  | Comma-separated. Only needed until `rotate-master-key` has run, and to read old backups |

### File storage

| Setting | Default | Meaning |
|---|---|---|
| `NEUROPTRA_STORAGE_BACKEND` | `local` | `local` or `s3` |
| `NEUROPTRA_S3_BUCKET` |  | Name of the bucket. Required with `s3` |
| `NEUROPTRA_S3_PREFIX` |  | Put in front of every object name, if the bucket is used for other things as well |
| `NEUROPTRA_S3_REGION` |  | Region of the bucket |
| `NEUROPTRA_S3_ENDPOINT_URL` |  | Address of an S3-compatible server. Empty means Amazon S3 |
| `NEUROPTRA_S3_ACCESS_KEY_ID` |  | Empty means the usual AWS sources, such as the role of the machine |
| `NEUROPTRA_S3_SECRET_ACCESS_KEY` |  | Belongs to the access key |
| `NEUROPTRA_VAR_DIR` | `backend/var` | Development data, and the storage and work directory where nothing else is set. For an installed package `./var` |
| `NEUROPTRA_WORK_DIR` |  | Decrypted files are here while a job or an export runs. Use memory (tmpfs) or an encrypted local disk that is in no backup. Empty means `work` in `NEUROPTRA_VAR_DIR` |

### Background jobs

| Setting | Default | Meaning |
|---|---|---|
| `NEUROPTRA_JOB_BACKEND` | `thread` | `thread` runs jobs in the API process, for one small server. `celery` uses separate workers and needs Redis. `inline` is for tests and refused in production |
| `NEUROPTRA_JOB_THREADS` | `2` | Jobs at the same time with `thread` |
| `NEUROPTRA_REDIS_URL` |  | `redis://:password@host:6379/0`. Required with `celery` |
| `NEUROPTRA_JOB_HEARTBEAT_SECONDS` | `10` | How often a running job reports that it is alive |
| `NEUROPTRA_JOB_STALE_SECONDS` | `90` | A job counts as lost after this time without a report. At least three times the value above |
| `NEUROPTRA_JOB_MAX_ATTEMPTS` | `2` | How often a job is started if its process keeps dying |
| `NEUROPTRA_JOB_MAX_MINUTES` | `180` | A job that takes longer is stopped |
| `NEUROPTRA_MODELS_DIR` |  | Directory with trained models, see `docs/AI_MODELS.md`. The API and all workers need it under the same path |
| `NEUROPTRA_MODELS_PYTHON` |  | Python interpreter with the packages of the models. Empty means the one that runs NeurOptra. Only needed where jobs run |

### Email

| Setting | Default | Meaning |
|---|---|---|
| `NEUROPTRA_SMTP_HOST` |  | Without it nobody can register, be invited or reset a password in production |
| `NEUROPTRA_SMTP_PORT` | `587` | Usually 587 for `starttls`, 465 for `tls` |
| `NEUROPTRA_SMTP_USERNAME` |  | Empty means without signing in |
| `NEUROPTRA_SMTP_PASSWORD` |  | Belongs to the user name |
| `NEUROPTRA_SMTP_SECURITY` | `starttls` | `starttls`, `tls` or `none`. Certificates are always checked |
| `NEUROPTRA_MAIL_FROM` | `NeurOptra <no-reply@localhost>` | Sender. Set it to an address your mail server may send from |

### Accounts and sessions

| Setting | Default | Meaning |
|---|---|---|
| `NEUROPTRA_REGISTRATION` | `open` | `open`: anybody can register an account or a new institution. `invitation`: accounts are created only with the invitation of an institution; its first administrator is made with `neuroptra create-admin` |
| `NEUROPTRA_SESSION_IDLE_MINUTES` | `30` | Sign-out after this time without activity, 5 to 240. Institutions have a setting of their own |
| `NEUROPTRA_SESSION_ABSOLUTE_HOURS` | `12` | Sign-out after this time in any case, up to 24 |
| `NEUROPTRA_LOGIN_MAX_FAILURES_PER_ACCOUNT` | `5` | Failed sign-ins within the window before an account is locked for a while |
| `NEUROPTRA_LOGIN_MAX_FAILURES_PER_ADDRESS` | `30` | The same for one network address. Raise it if a whole hospital shares one address |
| `NEUROPTRA_LOGIN_WINDOW_MINUTES` | `15` | Length of the window |
| `NEUROPTRA_TRUSTED_PROXIES` |  | Comma-separated addresses or networks of the reverse proxies in front of the API. Without it all visitors seem to have the address of the proxy, and one person's failed sign-ins lock out everybody |
| `NEUROPTRA_AUTH_FLOOR_MS` | `350` | Answers about accounts never come faster than this, so that their duration reveals nothing |
| `NEUROPTRA_ARGON2_TIME_COST` | `3` | Cost of a password hash (Argon2id): rounds |
| `NEUROPTRA_ARGON2_MEMORY_KIB` | `65536` | Memory per hash |
| `NEUROPTRA_ARGON2_PARALLELISM` | `4` | Threads per hash |

### Limits

| Setting | Default | Meaning |
|---|---|---|
| `NEUROPTRA_STORAGE_QUOTA_GB` | `100` | For all files in the cases that one account owns: images, masks, surfaces and their versions. The documents of the plans, which are in the database, have the same limit once more |
| `NEUROPTRA_UPLOAD_CHUNK_MB` | `8` | Size of the pieces in which files are uploaded, 1 to 64. The reverse proxy must let them through |
| `NEUROPTRA_UPLOAD_MAX_FILES` | `20000` | Files in one upload |
| `NEUROPTRA_UPLOAD_MAX_FILE_GB` | `8` | Size of one file |
| `NEUROPTRA_UPLOAD_MAX_TOTAL_GB` | `20` | Size of one upload |
| `NEUROPTRA_UPLOAD_EXPIRY_HOURS` | `24` | An upload that nobody continued for this long is removed |
| `NEUROPTRA_MAX_VOLUME_MB` | `2048` | Largest image in memory. A job can need twelve times as much, see [sizing](#requirements-and-size) |
| `NEUROPTRA_MAX_GEOMETRY_MB` | `512` | Largest model that can be saved. The reverse proxy must let it through |

### Operation

| Setting | Default | Meaning |
|---|---|---|
| `NEUROPTRA_RETENTION_AUTOMATIC` | `true` | Whether the API deletes archived cases when the period set by their institution is over |
| `NEUROPTRA_LOG_LEVEL` | `INFO` | `DEBUG`, `INFO`, `WARNING` or `ERROR` |
| `NEUROPTRA_LOG_FORMAT` | `auto` | `json`, `text` or `auto` (JSON in production) |
| `NEUROPTRA_DB_POOL_SIZE` | `10` | Database connections that a process keeps open. It opens up to twice as many when it needs them |

### Web application

| Setting | Default | Meaning |
|---|---|---|
| `SUPPORT_EMAIL` |  | Address on the contact page |
| `SITE_OPERATOR`, `SITE_DATA_PROTECTION_CONTACT`, `SITE_LEGAL_BASIS`, `SITE_HOSTING`, `SITE_BACKUP_PERIOD`, `SITE_SUPERVISORY_AUTHORITY` |  | What your institution has to say on the page Privacy. A passage without a text stays a marked gap |
| `SITE_LIABILITY`, `SITE_APPLICABLE_LAW` |  | The same for the page Terms of use |
| `NEXT_OUTPUT` |  | `standalone` when building: the result runs without `node_modules` |
| `NEUROPTRA_API_URL` | `http://127.0.0.1:8000` | When building: where the web application finds the API if no reverse proxy sends `/api/` there. Only for development |

## Keys

The commands in this guide are written for the containers, in `deploy/`. Without containers, leave out
`docker compose exec api` and run `neuroptra` with the environment of the service.

`docker compose exec api neuroptra generate-keys` makes a new pair of keys. So do the two `openssl`
commands above.

**The master key** encrypts one key per case, and those encrypt the files. Whoever has the master key and
a copy of the data can read every image. Whoever loses it loses all images: there is no other way to read
them. Keep it where only administrators get it, such as a password manager or a safe, and never in a
backup of the data. `check-config` prints its number, so that you can tell which copy belongs to an
installation.

Replace it if somebody may have seen it, or as often as your rules demand:

1. Make a new key. Set it as `NEUROPTRA_MASTER_KEY` and move the old one to
   `NEUROPTRA_MASTER_KEY_PREVIOUS`.
2. Restart the API and all workers with it: `docker compose up -d`.
3. `docker compose exec api neuroptra rotate-master-key`. It takes seconds, because only the keys of the
   cases are encrypted again, not the files. People can go on working, and it can be repeated at any time.
4. Remove `NEUROPTRA_MASTER_KEY_PREVIOUS` and restart once more. Keep the old key in your safe for as long
   as you have backups from before.

If somebody has the old master key **and** a copy of the database from before, the change does not help:
the keys of the cases are still the same. Then only new cases are safe.

**The secret key** signs the audit trail and the codes that protect forms. Replace it the same way with
`NEUROPTRA_SECRET_KEY_PREVIOUS`, without a command. People stay signed in, but have to reload open pages.
The earlier key stays in the settings for as long as you want to verify the entries that were signed with
it.

### Changing the passwords

The database password is set when the database is created. To change it later, in `deploy/`:

```bash
new=$(openssl rand -hex 24)
echo "ALTER ROLE neuroptra PASSWORD '$new'" | docker compose exec -T db psql --username postgres
echo "$new"        # DATABASE_PASSWORD in .env
docker compose up -d
```

Between the second and the last step, new connections to the database fail. For Redis, change
`REDIS_PASSWORD` in `.env` and run `docker compose up -d`.

## Database

`migrate` creates the tables and updates them after an upgrade. It does all of it or nothing, and two at
the same time wait for each other. The migrations are in `backend/neuroptra/migrations`. A production
server never changes its tables by itself: until the command has run, `/api/health/ready` answers 503 and
names `migrations pending`. In `deploy/`, the service `migrate` does it at every start.

Give the program only the right to read and write rows, as both instructions above do. Triggers refuse
every change to the audit trail, and only the owner of the tables could remove them.

Every process opens up to twice `NEUROPTRA_DB_POOL_SIZE` connections. PostgreSQL accepts 100 by default,
so raise `max_connections` for more than four processes of the API.

## People and institutions

`create-admin` makes the first administrator of a new institution. It works again for further
institutions:

```bash
docker compose exec api neuroptra create-admin --email chief@example.org --name "Clara Chief" --institution "Example Hospital"
```

It asks for the password, or reads it from the standard input with `--password-stdin`. The account does
not have to confirm its address. Everything else is done in the application: the administrator invites
colleagues, sets their roles, demands two-factor authentication, and decides on sharing outside of the
institution, retention and the automatic sign-out.

- The installation with one command sets `NEUROPTRA_REGISTRATION=invitation`: accounts are created only with
  the invitation of an institution, and `create-admin` as above makes the first administrator of every
  institution. In an installation by hand the default is `open`. Then **anybody who can reach the server can
  register** an account of their own, if they can read mail at the address they enter. They see nobody
  else's data. In any case, keep the server in a network where only your people are if you can, or have the
  reverse proxy ask for something first (VPN, client certificates).
- An institution is joined by invitation only. A registration with the name of an institution creates a
  new one. An institution sends at most three invitations per hour to one address, and at most 50 in all.
- A forgotten password on a server without mail: `docker compose exec api neuroptra reset-password person@example.org`
  asks for a new one, signs the person out everywhere and leaves the second factor as it is.
- Lost phone and lost recovery codes: `docker compose exec api neuroptra reset-mfa person@example.org`.
  Make sure first that the person who asks is the owner of the account. An administrator can do the same
  for the members of the institution on the page **Administration**, in the menu of the member (**Remove
  second factor**). The command is for accounts without an institution, and for an administrator when there
  is no other one.
- Too many wrong passwords lock an account for up to 15 minutes. The lock ends by itself, and choosing a
  new password by mail works meanwhile. After too many wrong codes of the second factor, only waiting helps.

## Email

Without a mail server nobody can register, be invited or choose a new password; the pages say so. Enter
the server as `NEUROPTRA_SMTP_HOST` and so on, set `NEUROPTRA_MAIL_FROM` to an address it may send from,
and try `docker compose exec api neuroptra test-email person@example.org`.

The API sends the mail itself. After four attempts it gives a message up, and its log says
`An email could not be delivered`; the person has to ask for another one. Messages contain links. They
never say anything about a case, and an invitation does not name the institution: anybody can register
one, so its name is a text from outside. The page behind the link shows it.

## File storage

**A directory** (`NEUROPTRA_STORAGE_BACKEND=local`) is the simple way and the one for a single server. The
API and all workers need the same directory, so workers on other machines need a network file system.

**An S3-compatible bucket** (`s3`) is the way for several machines. The files are encrypted before they
leave NeurOptra. The bucket needs:

- no public access, and an account for NeurOptra that may do no more than `s3:ListBucket` on the bucket
  and `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject` and `s3:AbortMultipartUpload` on its objects;
- a lifecycle rule that removes incomplete multipart uploads after a day. They stay behind when a process
  dies while it writes;
- a decision about versioning. It protects against mistakes, but keeps the files of deleted cases. If you
  turn it on, add a rule that removes old versions after the time you keep backups.

With Compose, the workers have no connection to the outside and need one for the bucket. In
`docker-compose.override.yml`:

```yaml
services:
  worker:
    networks: [data, proxy]
```

There is no command that moves files from one kind of storage to the other. The names are the same in both
(`cases/...`), so a stopped installation can be moved by copying the directory into the bucket, or back.

## Background jobs and trained models

With `celery`, jobs are handed to the workers through Redis. The state of every job is in the database:

- A worker that stops in an orderly way finishes its job first. In a container it has five minutes for
  this.
- If a worker dies, the job is started once more after `NEUROPTRA_JOB_STALE_SECONDS`, then given up with
  an explanation.
- If Redis loses its data, the API hands the waiting jobs over again after ten minutes. Jobs that were started
  while Redis was away follow about a minute after its return.

Run workers wherever there is capacity. They need the same version, settings, database, storage and Redis
as the API, and a directory for decrypted files that nobody else can read.

**Trained models** are optional; nothing is included. `docs/AI_MODELS.md` says how a model is packed and
installed. For the operation of the server:

- `NEUROPTRA_MODELS_DIR` has to be there on the API and on every worker, under the same path and with the
  same content. Only the workers need the libraries (`NEUROPTRA_MODELS_PYTHON`).
- With Compose, build an image for the worker on top of `neuroptra-api` that has the libraries, and mount
  the directory read-only into both services, in `docker-compose.override.yml`.
- Every worker takes every kind of job. There is no way yet to send only model jobs to a worker with a
  GPU, so with one such machine, run all workers there, or give every worker the libraries.
- Models run as programs of their own, without the keys of NeurOptra in their environment. Nothing in
  NeurOptra keeps them from using the network. The workers in `deploy/` have no way out; without
  containers, block outgoing connections of the workers in the firewall.

## Reverse proxy

`deploy/nginx/neuroptra.conf.template` meets all of this. With another proxy, make sure of the following:

- **HTTPS only.** Unencrypted requests are sent on to the encrypted address. The cookie is not sent
  without encryption.
- `/api/` goes to the API, everything else to the web application, under the same name. The path stays as
  it is.
- The proxy **replaces** `X-Forwarded-For` by the address of the visitor, instead of adding to what the
  visitor has sent, and it is listed in `NEUROPTRA_TRUSTED_PROXIES`. Both the lock against guessing and
  the audit trail use it.
- Bodies up to `NEUROPTRA_UPLOAD_CHUNK_MB`, at least 60 MB for reports with pictures, and for `/api/` up to
  `NEUROPTRA_MAX_GEOMETRY_MB` + 1 MB if large models are to be saved. `Content-Encoding` and `ETag` are
  passed on unchanged.
- Bodies and answers are passed on at once and not written to a disk, where they would not be encrypted.
- Requests may take 300 seconds. Reports and exports of large cases need a while before the first byte.
- A limit per address for `POST` under `/api/auth/`, stricter for `register`, `resend-verification` and
  `forgot-password`, which send mail. The API has no limit of its own for these three, except three
  messages of a kind per address and hour.
- No query strings in the log: a search can contain the name of a patient, links from mails contain codes.
- No security headers in addition to those of the application, except HSTS for the pages.
- Nobody can reach the API, the web application, PostgreSQL or Redis past the proxy.

## Backup and recovery

Four things belong to an installation. Losing one of the first three means losing the images:

| What | Where | How it is secured |
|---|---|---|
| The master key, with earlier ones | `deploy/.env` | By hand, apart from everything else |
| Database: accounts, cases, plans, audit trail, encrypted keys of the cases | PostgreSQL | `backup.sh` |
| Files: images, masks, models, all encrypted | Volume `files` or the bucket | `backup.sh`, or the bucket itself |
| Secret key, other settings, certificate | `deploy/.env`, `deploy/tls` | By hand, with the master key |

Redis needs no backup, and the directory for decrypted files must never be in one.

### Making backups

```bash
cd deploy
./backup.sh /srv/backup
```

With `install.sh`, this runs every night. Every run makes a directory such as `/srv/backup/2026-12-28T032257Z`. People can go on working. Files that
the previous backup had as well take no more space. The script ends with an error if a file is missing
that the database knows about, so check its result:

```
# /etc/cron.d/neuroptra
MAILTO=admin@example.org
BACKUP_KEEP_DAYS=30
BACKUP_RECIPIENT=age1...
15 2 * * *  root  /opt/neuroptra/deploy/backup.sh /srv/backup
```

- **The database holds names, notes and email addresses as readable text.** Encrypt it: `BACKUP_RECIPIENT`
  is a public key of [age](https://age-encryption.org). Install this program on the server
  (`apt-get install age`), but make the pair of keys with `age-keygen` somewhere else. Keep the private key
  where the master key is. Backups from before stay readable, so delete them as soon as there is an encrypted
  one; its files stay, because they are hard links. While `neuroptra update` installs a version that changes the tables, it keeps a
  readable copy in `/var/lib/neuroptra`, because the server could not go back with the encrypted one.
- **Copy the directory to another machine**, in another building if possible. Copies that the server
  itself cannot change or delete also help against extortion. `rsync --archive --hard-links` keeps the
  saved space.
- `BACKUP_KEEP_DAYS` deletes older backups. How long you keep them decides how long a deleted case can
  still be read, see [Retention and deletion](#retention-and-deletion).
- With S3 storage only the database is backed up. Protect the bucket with versioning or replication.
- Without containers: `pg_dump --format custom` first, then copy the storage directory. In this order the
  copy has every file that the dump refers to, except those of cases that were deleted in between. Files
  never change, so an incremental copy is enough. To restore, follow the steps of `restore.sh`: stop
  everything, `pg_restore`, empty the table `sessions`, copy the files, `neuroptra migrate`,
  `neuroptra verify-audit`.

### Restoring

On the same server or on a new one with the same `deploy/` directory and the keys in `.env`:

```bash
cd deploy
BACKUP_IDENTITY=/path/to/age-key.txt ./restore.sh /srv/backup/2026-12-28T032257Z
```

With `install.sh`, it is `sudo neuroptra restore /var/backups/neuroptra/2026-12-28T032257Z`. If the backup is
encrypted, the private key has to be on the server for this moment:
`sudo BACKUP_IDENTITY=/root/age-key.txt neuroptra restore ...`. Delete it there afterwards.

The script checks the backup and the keys before it changes anything, asks for confirmation, replaces all
data, and verifies the audit trail. Everybody is signed out. **Everything is as it was at the time of the
backup, also what protects data**: deleted cases are back, ended shares work again, disabled accounts are
active, and changed passwords are the old ones. Go through these before people use it again. The audit
trail since then is gone, too. If you may need what is there now, make a backup of it into another
directory first.

For files in a bucket, bring the bucket to the same time first, and then run the script for the database.

### If a server is lost

**With `install.sh`** you need a backup and the two keys:

1. Run `install.sh` on the new server as before. The administrator that you enter is replaced by the backup.
2. Put the two saved keys in the place of the new ones: `sudo nano /opt/neuroptra/deploy/.env`.
3. Copy the backup there, on your computer with `scp -r 2026-12-28T032257Z root@203.0.113.5:`, and enter on the
   server `sudo neuroptra restore /root/2026-12-28T032257Z`. For an encrypted one, first enter
   `sudo apt-get install age`, and see [Restoring](#restoring).
4. Let the name in the DNS point to the new server, then `sudo neuroptra certificate`.
5. Sign in with an account of the backup, open a case, look at an image. Updates and the backup every night run
   already.

**By hand:**

1. Set up a new server up to step 2 of [Production with Docker Compose](#production-with-docker-compose),
   with the same or a newer version of NeurOptra and the saved `.env`.
2. `docker compose build --pull`, then `restore.sh`. An empty installation needs no first start.
3. `docker compose exec api neuroptra check-config`, sign in, open a case, look at an image.
4. Let the name in the DNS point to the new server.

**Try this once before you need it, and then regularly.** Restoring four cases with 340 MB took 42 seconds
here; what you lose is what was done since the last backup, up to a day with one backup per night. For
less, use the continuous archiving of PostgreSQL and back up the files more often.

## Retention and deletion

**Archived cases** are deleted automatically if an administrator has set a period for the institution. The
API looks for them once an hour. `neuroptra retention --dry-run` shows what is due. To do it by hand or
with cron instead, set `NEUROPTRA_RETENTION_AUTOMATIC=false` and run `neuroptra retention`. Cases that are
not archived and cases of people without an institution are never deleted automatically. When somebody
moves an account into the institution, the period of the cases they bring along begins on that day.

**Deleting a case** cannot be undone. NeurOptra first destroys the encrypted key of the case, then deletes
its files and rows. Without the key the files cannot be read, even if a copy of them turned up on a disk.
What stays is the audit trail: who did what and when, with the internal number of the case, but not its
name.

What this cannot promise:

- **Backups made before still have the key and the files.** The case is only gone when the last of them is
  deleted. The same goes for snapshots of disks and virtual machines and for old versions in a bucket.
- PostgreSQL keeps deleted rows in its files until it reuses the space, and in its write-ahead log for a
  while. Somebody with the disk **and** the master key could find the encrypted key there. That is one
  more reason for encrypted disks.
- Reports, images and models that people have downloaded are out of reach.

Expired uploads, sessions, links and files without a case are removed once an hour as well, and models that
somebody deleted more than a day ago, unless a plan or an earlier version of one still shows them. Earlier
versions of plans are thinned out: every save of the last 24 hours stays, then the last one of each hour, and
after 30 days the last one of each day. `neuroptra cleanup` does it at once, for up to 200 models each time.

## Upgrades

A server that was set up with `install.sh` does this by itself, see
[A server in one command](#a-server-in-one-command). By hand:

```bash
cd deploy
./backup.sh /srv/backup
git fetch --tags && git checkout v1.1.0          # or unpack the new version
docker compose build --pull
docker compose stop web api worker               # running jobs may finish
docker compose up -d --wait                      # updates the tables first
docker compose exec api neuroptra check-config
```

People see a message that NeurOptra is not available for about half a minute. Read the notes of the new
version first and try it on the trial installation with a restored backup of the trial data.

API, workers and tables have to be of the same version, so do not leave old workers running. **There is no
way back for the tables**: to return to the earlier version, check it out, build it, and restore the
backup.

Repeat `docker compose build --pull` and `docker compose pull --ignore-buildable` followed by
`docker compose up -d --wait` regularly, once a month and whenever a serious fault in one of the parts
becomes known. It brings the corrections of the operating system, Python, Node.js, nginx, PostgreSQL 16
and Redis. The Python packages stay at the versions in `backend/requirements.lock`, the JavaScript
packages at those in `frontend/package-lock.json`, until a new version of NeurOptra changes them.

### Upgrading PostgreSQL

Version 16 gets corrections until November 2028. A newer major version cannot use the files of an older
one, and text is sorted by the rules of the operating system in the image. So for a new major version and
for another base than `trixie`, the data has to be written out and read in again:

1. `./backup.sh /srv/backup`, and note the name of the backup.
2. `docker compose down`, then `docker volume rm neuroptra_database neuroptra_database-socket`. This
   deletes the database; the backup is the only copy now.
3. Change the image in `docker-compose.yml`. The images of version 18 and later keep their data in
   `/var/lib/postgresql/18/docker`, so the volume has to be mounted at `/var/lib/postgresql`.
4. `./restore.sh /srv/backup/...`

This was tried with version 16 on both sides, not with a newer one.

## Monitoring and logs

**Is it alive?** `GET /api/health` answers as soon as the API runs. `GET /api/health/ready` answers 200 if
the database, the file storage and the queue work, and 503 otherwise with the part that does not. Neither
needs an account. It does not look for workers: `neuroptra check-config` counts them, and the page
"System" of administrators says if there is none.

**Logs** go to the standard output of every part: `docker compose logs api worker`. In production each
line is JSON, except for a few at the start. They contain no names of patients, no file names, no search
terms and no codes from links. They do contain the numbers of cases and accounts and the network addresses
of visitors, so treat them as personal data. Compose keeps 10 files of 20 MB per part; send them elsewhere
if you have to keep them longer. Every answer of the API has an `X-Request-ID` that is also in the logs
of nginx and the API.

Watch for these:

| Sign | Meaning |
|---|---|
| `/api/health/ready` is not 200 | A part is down. The log of the API says why |
| `check-config` counts no workers | Imports and other jobs wait |
| `Job ... lost its process`, `Job ... was given up` | Usually too little memory for the workers |
| `An email could not be delivered` | Look at the mail server. The message is lost |
| `Unexpected error` | A fault in NeurOptra. The log has the details |
| A request line with status 499 | Nothing to do. The visitor left while sending, for example by closing the window during an upload |
| `A stored file cannot be read` | A damaged or missing file. Restore it from the backup, and check the disk |
| `Cleanup step ... failed` | Expired or deleted data may still be there |
| `neuroptra verify-audit` ends with status 1 | Entries were changed or removed. Run it every night |
| The backup ends with an error, or there is none from last night | |
| Less than a fifth of the disk is free; the certificate ends within two weeks | |

There are no metrics for Prometheus or similar programs yet.

## Closed networks

NeurOptra needs no connection to the internet to run: no fonts, scripts, maps or other services from
outside, no telemetry. Only mail leaves it, and that can be a server in your network. To install it
without a connection:

```bash
# on a machine with a connection, in deploy/ with a filled-in .env
docker compose build --pull && docker compose pull --ignore-buildable
docker save $(docker compose config --images | sort -u) | gzip > neuroptra-images.tar.gz
# on the server
gunzip -c neuroptra-images.tar.gz | docker load
docker compose up -d --wait
```

If your certificate comes from an authority of your own, the browsers have to know it. For a mail server
or a bucket with such a certificate, the API has to know it as well: mount a file with the certificates of
all authorities you need and name it in `SSL_CERT_FILE` (mail) and `AWS_CA_BUNDLE` (bucket), in
`docker-compose.override.yml`.

## Before people use it

- [ ] `NEUROPTRA_ENV` is `production`, and `check-config` reports no problem and no warning
- [ ] The two keys are in a safe place, and somebody besides you can get them
- [ ] The disks are encrypted, and swapping is off or encrypted
- [ ] Only the ports 80 and 443 can be reached, from the networks that need them, and the port 22 (SSH) from where you
  look after the server
- [ ] A backup runs every night, is copied to another machine, and has been restored once
- [ ] Somebody gets a message if the server, an update, a backup or `verify-audit` fails
- [ ] If updates come by themselves: a second factor at GitHub, and nobody else can write to the branch
- [ ] Two-factor authentication is mandatory for the institution
- [ ] Retention, automatic sign-out and sharing are set as your institution demands
- [ ] Your institution has decided which data may be stored, and on which legal basis
- [ ] The pages Privacy and Terms of use have no marked gaps left (`SITE_…` in the [settings](#web-application)),
      and somebody responsible has read them
- [ ] Everybody knows that NeurOptra is not a medical device

## What was tested

With the files in `deploy/`, on one machine with 4 cores and 16 GB:

- The installation with one command on an empty server with Ubuntu 24.04 (a container with systemd that stands for
  one): the questions, Docker, the certificate, the administrator, the timers. The certificate came from a test
  authority that speaks the language of Let's Encrypt, not from Let's Encrypt itself.
- The same with Debian 13 and Ubuntu 26.04: the installation with one order of a certificate, a backup, an update, a
  restart of the server, and the command once more to add a mail server and a certificate of one's own.
- Updates on the server with Ubuntu 24.04. One that works, and then those that cannot be built, do not start, change
  the tables and do not start, are older than the database, have a mistake in the settings of nginx, or find the disk
  full. In each of these cases the earlier version ran again with its data, also with encrypted backups, and also after
  everything was killed in the middle of the update or while it was going back.
- On the same server: the weekly rebuild, also with a newer Docker, a restart of Docker and of the server, a newer
  certificate of one's own, `neuroptra restore` with an encrypted backup, and the same with a wrong key.
- Building both images and starting everything from nothing. Accounts with a second factor, uploads of up
  to 315 MB, imports, segmentation, registration, plans, reports and exports, through HTTPS and partly in
  a real browser.
- Restarting and killing each part while it worked, a lost Redis, a full disk for decrypted files.
- Backups while in use, restoring to the same and to an empty installation, refusing damaged backups and
  wrong keys.
- Replacing the master key, the password of the database and that of Redis.
- The settings of nginx for TLS, limits, large bodies and slow connections.
- The database user, network and file system of each container: what it must not reach is out of reach.

Not tested:

- **A real mail provider and a real S3 service.** Mail was tried with test servers, S3 with a simulation
  of its interface.
- **Load.** Nobody has measured how many people can work at the same time.
- **An independent security review.** There was none. `docs/SECURITY.md` lists the known gaps.
- Trained models with a GPU, and real published models.
- ARM64 processors, Podman, Kubernetes, network file systems, other reverse proxies than nginx.
- PostgreSQL in other versions than 16, Python in other versions than 3.13.
- An upgrade from an earlier release: this is the first one. Updates were tried with changed copies of it.
- The service files for an installation without containers were only checked for mistakes in their syntax.
- The installation with one command on Debian 12 and on Ubuntu 22.04.
