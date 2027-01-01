#!/usr/bin/env bash
# Backs up an installation that runs with docker-compose.yml: the database and the encrypted files.
#
#   ./backup.sh DIRECTORY
#
# Every run makes a new directory in DIRECTORY, named after the time in UTC. It contains:
#
#   database.dump   accounts, cases, plans, the audit trail and the wrapped keys of the cases. Names and
#                   notes are readable in it. With BACKUP_RECIPIENT=age1... it is encrypted for this
#                   public key of "age" (https://age-encryption.org) and called database.dump.age.
#   files/          images, masks and models as NeurOptra has encrypted them. They never change, so
#                   what the backup before had as well is a hard link and takes no space.
#   manifest.txt    version, time, checksum, and which keys are needed to read it
#
# READABLE_COPY=FILE also writes the database to this file without encrypting it. "neuroptra update" needs
# it to go back to the version before, and deletes it at the end.
#
# The keys themselves (.env) are not in it: whoever has both can read everything. Keep them elsewhere.
#
# BACKUP_KEEP_DAYS=30 deletes older backups at the end, if this one is complete. A case that was deleted
# in NeurOptra can be read again from any backup made before, so keep them only as long as you need them.
#
# People can work while this runs. With S3 storage only the database is backed up here.
set -euo pipefail
umask 077
export LC_ALL=C

fail() {
    echo "backup: $*" >&2
    exit 1
}

here=$(cd "$(dirname "$0")" && pwd)
[ $# -eq 1 ] || fail "Name the directory for the backups: $0 DIRECTORY"
target=$(cd "$1" 2>/dev/null && pwd) || fail "There is no directory $1"
# deploy/.env can name the key as well. What is set here, even to nothing, comes first.
[ -n "${BACKUP_RECIPIENT+set}" ] \
    || BACKUP_RECIPIENT=$(sed -n 's/^BACKUP_RECIPIENT=//p' "$here/.env" | tail -n 1 | tr -d "\"'")
[[ ${BACKUP_KEEP_DAYS:-1} =~ ^[1-9][0-9]*$ ]] || fail "BACKUP_KEEP_DAYS must be a number of days."

[ -z "$BACKUP_RECIPIENT" ] || command -v age > /dev/null \
    || fail "BACKUP_RECIPIENT needs the program age. To install it: apt-get install age"

compose() { (cd "$here" && docker compose --progress quiet "$@"); }
query() { compose exec -T db psql --username postgres --dbname neuroptra --no-align --tuples-only --command "$1" < /dev/null; }
in_storage() { compose run --rm --no-deps -T api sh -c "cd /var/lib/neuroptra/storage && $1"; }
files_in() { (cd "$1" && find . -type f -printf "$2\n" | sort); }

exec 9< "$target"
flock --nonblock 9 || fail "Another backup to $target is running."
name=$(date -u +%Y-%m-%dT%H%M%SZ)
draft=$target/.unfinished
rm -rf -- "$draft"
mkdir "$draft" "$draft/files"
lists=$(mktemp -d)
trap 'rm -rf -- "$lists"' EXIT

echo "Backing up the database ..."
expected="SELECT 'cases/' || case_id || '/' || id || ' ' || stored_size FROM blobs"
query "$expected" | sort > "$lists/expected"
dump=database.dump
dump_database() { compose exec -T db pg_dump --username postgres --format custom neuroptra < /dev/null; }
if [ -n "$BACKUP_RECIPIENT" ]; then
    dump=database.dump.age
    dump_database | tee "${READABLE_COPY:-/dev/null}" | age --recipient "$BACKUP_RECIPIENT" > "$draft/$dump"
else
    dump_database > "$draft/$dump"
fi

missing=0
# shellcheck disable=SC2016  # the variable is one of the container
storage=$(in_storage 'echo "${NEUROPTRA_STORAGE_BACKEND:-local}"' < /dev/null)
if [ "$storage" = s3 ]; then
    echo "The files are in a bucket. Protect it there, see docs/DEPLOYMENT.md."
else
    echo "Backing up the files ..."
    in_storage "find . -type f ! -name '.*' -printf '%P\n'" < /dev/null | sort > "$lists/now"
    previous=$(find "$target" -mindepth 1 -maxdepth 1 -type d -name '????-??-??T??????Z' | sort | tail -n 1)
    if [ -n "$previous" ]; then
        cp --archive --link "$previous/files/." "$draft/files/"
        files_in "$draft/files" %P > "$lists/before"
        comm -13 "$lists/now" "$lists/before" | (cd "$draft/files" && xargs --no-run-if-empty --delimiter '\n' rm --)
        find "$draft/files" -mindepth 1 -type d -empty -delete
    else
        : > "$lists/before"
    fi
    comm -23 "$lists/now" "$lists/before" > "$lists/new"
    if [ -s "$lists/new" ]; then
        in_storage "tar --create --ignore-failed-read --files-from -" < "$lists/new" \
            | tar --extract --directory "$draft/files"
    fi
    files_in "$draft/files" '%P %s' > "$lists/copied"
    missing=$(comm -23 "$lists/expected" "$lists/copied" | wc -l)
fi

{
    echo "version: $(in_storage 'neuroptra --version' < /dev/null)"
    echo "made: $name"
    echo "sha256: $(sha256sum "$draft/$dump" | cut -d ' ' -f 1)"
    echo "master keys: $(query 'SELECT master_key_id FROM case_keys UNION SELECT totp_key_id FROM users WHERE totp_key_id IS NOT NULL' | xargs)"
    echo "secret keys: $(query 'SELECT key_id FROM audit_entries UNION SELECT key_id FROM audit_chains' | xargs)"
    echo "storage: $storage"
    echo "files: $(find "$draft/files" -type f | wc -l)"
} > "$draft/manifest.txt"
sync
mv "$draft" "$target/$name"
echo "Finished: $target/$name ($(du -sh "$target/$name" | cut -f 1))"

if [ "$missing" -gt 0 ]; then
    fail "$missing files that the database refers to are not in this backup. If somebody deleted a case or
a part of it in the meantime, this is the reason. Run the backup again. If it stays, files are lost."
fi

if [ -n "${BACKUP_KEEP_DAYS:-}" ]; then
    oldest=$(date -u -d "$BACKUP_KEEP_DAYS days ago" +%Y-%m-%dT%H%M%SZ)
    for old in "$target"/????-??-??T??????Z; do
        if [[ $(basename "$old") < $oldest ]]; then
            rm -rf -- "$old"
            echo "Deleted the old backup $(basename "$old")"
        fi
    done
fi
