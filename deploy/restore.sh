#!/usr/bin/env bash
# Replaces all data of an installation by a backup that backup.sh has made.
#
#   ./restore.sh DIRECTORY/2026-01-31T020000Z
#
# It works on the server that made the backup and on a new one with the same deployment files and the
# same keys in .env. For an encrypted database (database.dump.age), name the private key:
#
#   BACKUP_IDENTITY=/path/to/key.txt ./restore.sh DIRECTORY/2026-01-31T020000Z
#
# or, as READABLE_COPY, the file that backup.sh has written at the same time.
#
# --yes skips the question whether the current data may be replaced.
set -euo pipefail
umask 077
export LC_ALL=C

fail() {
    echo "restore: $*" >&2
    exit 1
}

here=$(cd "$(dirname "$0")" && pwd)
confirmed=no
if [ "${1:-}" = --yes ]; then
    confirmed=yes
    shift
fi
[ $# -eq 1 ] || fail "Name the backup: $0 DIRECTORY/2026-01-31T020000Z"
backup=$(cd "$1" 2>/dev/null && pwd) || fail "There is no directory $1"
[ -f "$backup/manifest.txt" ] || fail "$backup is not a complete backup: manifest.txt is missing."

compose() { (cd "$here" && docker compose --progress quiet "$@"); }
from_manifest() { sed -n "s/^$1: //p" "$backup/manifest.txt"; }

echo "Checking the backup ..."
dump=$backup/database.dump
if [ -f "$dump.age" ]; then
    dump=$dump.age
    [ -n "${BACKUP_IDENTITY:-}${READABLE_COPY:-}" ] \
        || fail "The database is encrypted. Name the file with the private key in front of the command, after sudo:
sudo BACKUP_IDENTITY=/path/to/age-key.txt neuroptra restore $backup"
fi
echo "$(from_manifest sha256)  $dump" | sha256sum --check --status || fail "$dump is damaged: its checksum is wrong."
read_dump() {
    if [[ $dump != *.age ]]; then
        cat "$dump"
    elif [ -n "${READABLE_COPY:-}" ]; then
        cat "$READABLE_COPY"
    else
        age --decrypt --identity "$BACKUP_IDENTITY" "$dump"
    fi
}

# Without the right keys nothing could be read afterwards, so this comes before anything is changed
known=$(compose run --rm --no-deps -T api python -c '
from neuroptra.config import load_settings
from neuroptra.security.keys import fingerprint
s = load_settings()
print("master", *map(fingerprint, [s.master_key_bytes, *s.previous_master_keys]))
print("secret", *map(fingerprint, [s.secret_key.get_secret_value().encode(), *s.previous_secret_keys]))
' < /dev/null)
for kind in master secret; do
    for id in $(from_manifest "$kind keys"); do
        grep --quiet "^$kind .*$id" <<< "$known" || fail "This backup needs the $kind key with the number $id, which is not in .env.
Add it as NEUROPTRA_${kind^^}_KEY_PREVIOUS, or as NEUROPTRA_${kind^^}_KEY if it is the current one."
    done
done

read_dump > /dev/null || fail "The database of this backup cannot be read, see above. Nothing was changed.
An encrypted one needs the right private key and the program age. To install it: apt-get install age"

echo "Backup of $(from_manifest made), $(from_manifest version), $(from_manifest files) files."
if [ "$confirmed" = no ]; then
    echo "All current data of this installation will be replaced. What was added since the backup is lost."
    read -r -p "Type REPLACE to go on: " answer
    [ "$answer" = REPLACE ] || fail "Nothing was changed."
fi

echo "Stopping NeurOptra ..."
compose stop nginx web api worker
compose up --detach --wait db

echo "Restoring the database ..."
read_dump | compose exec -T db pg_restore --username postgres --dbname postgres --clean --if-exists --create --exit-on-error
# Who was signed out or disabled after the backup must not be signed in again
compose exec -T db psql --username postgres --dbname neuroptra --quiet --command 'DELETE FROM sessions' < /dev/null

if [ "$(from_manifest storage)" = s3 ]; then
    echo "The files of this backup are in a bucket. Restore them there, see docs/DEPLOYMENT.md."
else
    echo "Restoring the files ..."
    in_storage() { compose run --rm --no-deps -T api sh -c "cd /var/lib/neuroptra/storage && $1"; }
    tar --create --directory "$backup/files" . | in_storage "tar --extract --no-same-permissions --file -"
    # What the backup does not have belongs to cases that this database does not know
    comm -13 <(cd "$backup/files" && find . -type f | sort) <(in_storage "find . -type f" < /dev/null | sort) \
        | in_storage "xargs --no-run-if-empty --delimiter '\n' rm --"
fi

echo "Updating the database schema and checking the audit trail ..."
compose run --rm --no-deps -T migrate < /dev/null
compose run --rm --no-deps -T api neuroptra verify-audit < /dev/null || echo "restore: The audit trail is not intact, see above." >&2

echo "Starting NeurOptra ..."
compose up --detach --wait
cat <<EOT
Restored the state of $(from_manifest made). Everybody has to sign in again.
What was changed after that time is undone, also what protects data: deleted cases, ended shares,
disabled accounts and changed passwords are as they were. Check them before people use it again.
EOT
