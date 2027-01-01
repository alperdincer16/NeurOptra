#!/usr/bin/env bash
# Sets up NeurOptra on a server of its own: Docker, the program, a certificate, updates and backups.
#
#   curl -fsSLO https://raw.githubusercontent.com/alperdincer16/NeurOptra/main/deploy/install.sh
#   sudo bash install.sh
#
# The server needs Ubuntu 22.04 or Debian 12, or a newer one of them, a name in the DNS that leads to
# it, and the ports 80 and 443 for itself. docs/DEPLOYMENT.md tells more.
#
# It asks for what it has to know and then works for 10 to 20 minutes. Keys, passwords and data that are
# there already stay as they are, so it can be run again: after it was interrupted, or to add a mail
# server. An installation that is there is updated with "neuroptra update", not with this script.
#
# Options:
#   --certificate DIRECTORY   takes fullchain.pem and privkey.pem from there instead of asking Let's Encrypt,
#                             for example for a server that cannot be reached from the internet
#   --branch NAME, --repository ADDRESS, --directory PATH
set -euo pipefail
umask 022
export LC_ALL=C

repository=https://github.com/alperdincer16/NeurOptra.git
branch=main
directory=/opt/neuroptra
certificate=

# The answers
domain='' admin_name='' admin_email='' institution='' password=''
smtp_host='' smtp_port='' smtp_user='' smtp_password='' mail_from=''

bold=$(tput bold 2> /dev/null || true)
plain=$(tput sgr0 2> /dev/null || true)
step() { printf '\n%s%s%s\n' "$bold" "$*" "$plain"; }
note() { printf '  %s\n' "$*"; }
fail() {
    printf '\n%s\n' "The installation stopped: $*" >&2
    exit 1
}

compose() { (cd "$directory/deploy" && docker compose "$@"); }
# A new server often updates itself in the background, and only one program can install at a time
packages() { DEBIAN_FRONTEND=noninteractive apt-get -qq -o DPkg::Lock::Timeout=600 "$@" > /dev/null; }

# --------------------------------------------------------------------------------------------- questions

# VARIABLE QUESTION [DEFAULT]: the answer, or the default if it is empty. "-" as default allows no answer.
ask() {
    local answer default=${3:-}
    while :; do
        read -r -p "  $2$([ -z "${default#-}" ] || echo " [$default]"): " answer < /dev/tty || fail "no answer"
        answer=$(sed 's/^[[:space:]]*//; s/[[:space:]]*$//' <<< "${answer:-${default#-}}")
        if [ -n "$answer" ] || [ "$default" = - ]; then break; fi
    done
    printf -v "$1" %s "$answer"
}

# VARIABLE QUESTION: an answer that is not shown
ask_secret() {
    local answer
    IFS= read -r -s -p "  $2: " answer < /dev/tty || fail "no answer"
    echo
    printf -v "$1" %s "$answer"
}

# QUESTION: yes or no, where no is the default
agreed() {
    local answer
    read -r -p "  $1 [y/N]: " answer < /dev/tty || fail "no answer"
    [[ $answer == [yY]* ]]
}

is_email() { [[ $1 =~ ^[^[:space:]@\<\>\"\']+@[^[:space:]@\<\>\"\']+\.[^[:space:]@\<\>\"\']+$ ]]; }

ask_email() {
    while :; do
        ask "$1" "$2" "${3:-}"
        if is_email "${!1}"; then break; fi
        note "That is not an email address."
    done
}

ask_password() {
    local again
    while :; do
        ask_secret password "Password, at least 12 characters"
        if [ "${#password}" -lt 12 ]; then
            note "It is too short."
            continue
        fi
        ask_secret again "The same again"
        if [ "$password" = "$again" ]; then break; fi
        note "The two are different."
    done
}

# ------------------------------------------------------------------------------------------------ checks

check_machine() {
    [ "$(id -u)" = 0 ] || fail "it has to run as root. Put sudo in front of it."
    [ -r /etc/os-release ] || fail "it only knows Ubuntu and Debian."
    # shellcheck source=/dev/null
    . /etc/os-release
    case ${ID:-}:${VERSION_ID:-} in
        ubuntu:2[2-9].* | debian:1[2-9]) ;;
        *) fail "it needs Ubuntu 22.04 or Debian 12, or a newer one of them. This is ${PRETTY_NAME:-another system}." ;;
    esac
    { : < /dev/tty; } 2> /dev/null || fail "it asks a few questions and needs a terminal."
    case $(systemd-detect-virt --container 2> /dev/null || true) in
        openvz | lxc | lxc-libvirt)
            fail "this server is a container (OpenVZ or LXC), where Docker does not work. Choose a virtual machine (KVM)."
            ;;
    esac
    [ -d /run/systemd/system ] || fail "it needs a system that runs systemd."
    case $(uname -m) in
        x86_64) ;;
        aarch64) note "This server has ARM processors. NeurOptra was not tried on them." ;;
        *) fail "there are no packages for processors of the kind $(uname -m)." ;;
    esac

    local memory free
    memory=$(awk '$1 == "MemTotal:" { print int($2 / 1024 / 1024 + 0.5) }' /proc/meminfo)
    free=$(df --output=avail --block-size=1G / | tail -n 1 | tr -d ' ')
    [ "$memory" -ge 4 ] || fail "the server has $memory GB of memory. At least 8 are needed, 16 are better."
    if [ "$memory" -lt 8 ]; then note "The server has only $memory GB of memory. Large scans will fail. 16 GB are better."; fi
    [ "$free" -ge 20 ] || fail "only $free GB are free on the disk. 20 are needed for the program alone."
    [ -z "$(swapon --noheadings 2> /dev/null)" ] \
        || note "Swapping is on. Decrypted images can reach the disk that way, see docs/DEPLOYMENT.md."

    local users
    users=$(ss -Hltnp '( sport = :80 or sport = :443 )' | grep -v docker-proxy | grep -o '"[^"]*"' | sort -u | xargs || true)
    [ -z "$users" ] || fail "another program uses the ports 80 or 443: $users.
NeurOptra needs them. Remove that program, or take a server without one."
}

# NAME: whether the DNS leads to this server. If not, it says what is wrong.
leads_here() {
    local found six own
    found=$(getent ahostsv4 "$1" | awk '{ print $1 }' | sort -u | xargs || true)
    six=$(getent ahostsv6 "$1" | awk '$1 !~ /^::ffff:/ { print $1 }' | sort -u | xargs || true)
    own=$(ip -4 -oneline address show scope global | grep -v ': docker\|: br-\|: veth' | awk '{ split($4, a, "/"); print a[1] }' | xargs)
    if [ -n "$six" ]; then
        note "The DNS also has an IPv6 address for $1 (AAAA record, $six)."
        note "NeurOptra listens on IPv4 only. Remove that record."
        return 1
    fi
    if [ -z "$found" ]; then
        note "The DNS does not know $1 yet. Add an A record with the address $own."
        return 1
    fi
    if [[ " $own " == *" $found "* ]]; then return 0; fi
    note "In the DNS, $1 leads to $found, but this server has the address $own."
    note "That is only right if your provider passes on an address of its own."
    return 1
}

# ---------------------------------------------------------------------------------------------- settings

# NAME VALUE: sets a line of the settings, also one that is commented out
put() {
    NAME=$1 VALUE=$2 awk '
        !done && index($0, ENVIRON["NAME"] "=") == 1 || !done && index($0, "#" ENVIRON["NAME"] "=") == 1 {
            print ENVIRON["NAME"] "=" ENVIRON["VALUE"]
            done = 1
            next
        }
        { print }
        END { if (!done) print ENVIRON["NAME"] "=" ENVIRON["VALUE"] }' "$draft" > "$draft.part"
    cat "$draft.part" > "$draft"
    rm "$draft.part"
}

# TEXT: between single quotes, as Docker Compose reads it
quoted() { printf "'%s'" "${1//\'/\\\'}"; }

ask_mail() {
    note "NeurOptra sends mail to invite people and to let them choose a new password. Most web"
    note "hosts have a mail server for the mailboxes of your domain. You can also add it later."
    ask smtp_host "Name of the mail server, such as smtp.example.org (empty: later)" -
    [ -n "$smtp_host" ] || return 0
    ask smtp_port "Port" 587
    ask smtp_user "User name, mostly the complete address of the mailbox"
    ask_secret smtp_password "Password of the mailbox"
    if is_email "$smtp_user"; then
        ask_email mail_from "Address that the mail comes from" "$smtp_user"
    else
        ask_email mail_from "Address that the mail comes from"
    fi
}

put_mail() {
    [ -n "$smtp_host" ] || return 0
    put NEUROPTRA_SMTP_HOST "$(quoted "$smtp_host")"
    put NEUROPTRA_SMTP_PORT "$(quoted "$smtp_port")"
    put NEUROPTRA_SMTP_USERNAME "$(quoted "$smtp_user")"
    put NEUROPTRA_SMTP_PASSWORD "$(quoted "$smtp_password")"
    put NEUROPTRA_SMTP_SECURITY "$([ "$smtp_port" = 465 ] && echo tls || echo starttls)"
    put NEUROPTRA_MAIL_FROM "$(quoted "NeurOptra <$mail_from>")"
}

ask_all() {
    step "Where people will find NeurOptra"
    while :; do
        ask domain "Name, such as neuroptra.example.org"
        domain=${domain#http*://}
        domain=$(tr '[:upper:]' '[:lower:]' <<< "${domain%%/*}")
        if [[ $domain =~ ^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]([a-z0-9-]*[a-z0-9])$ ]]; then break; fi
        note "That is not the name of a server."
    done
    if leads_here "$domain"; then
        note "The DNS leads to this server."
    else
        note "You can go on. People can open NeurOptra as soon as the name leads here."
        agreed "Go on?" || fail "run it again when the name leads to this server."
    fi
    if [ -z "$certificate" ]; then
        note "The certificate comes from Let's Encrypt, free of charge. Its name becomes part of public lists."
        note "Terms of use: https://letsencrypt.org/repository/"
        agreed "Do you accept them?" \
            || fail "without a certificate nobody can sign in. For one of your own, add: --certificate DIRECTORY"
    fi

    step "The first administrator"
    ask admin_name "First and last name"
    ask_email admin_email "Email address, for signing in"
    ask institution "Name of the institution or practice"
    ask_password

    step "Mail"
    ask_mail
}

write_settings() {
    local cores memory workers
    cores=$(nproc)
    memory=$(awk '$1 == "MemTotal:" { print int($2 / 1024 / 1024 + 0.5) }' /proc/meminfo)
    draft=$directory/deploy/.env.draft
    (umask 077 && cp "$directory/deploy/.env.example" "$draft" && chmod 600 "$draft")
    put SERVER_NAME "$domain"
    put CERTIFICATE "$([ -n "$certificate" ] && echo own || echo automatic)"
    put NEUROPTRA_SECRET_KEY "$(openssl rand -base64 48)"
    put NEUROPTRA_MASTER_KEY "$(openssl rand -base64 32)"
    put DATABASE_PASSWORD "$(openssl rand -hex 24)"
    put REDIS_PASSWORD "$(openssl rand -hex 24)"
    put NEUROPTRA_REGISTRATION invitation
    put UPDATE_BRANCH "$branch"
    put_mail
    # Three gigabytes for everything else. One heavy job needs up to six.
    memory=$((memory > 6 ? memory - 3 : 3))
    workers=$((memory / 6 < cores / 2 ? memory / 6 : cores / 2))
    put WORKER_PROCESSES "$((workers > 1 ? workers : 1))"
    put WORKER_MEMORY "${memory}g"
    put WORK_SIZE "$((memory / 2))g"
    mv "$draft" "$directory/deploy/.env"
}

# ---------------------------------------------------------------------------------------------- programs

install_docker() {
    local version
    version=$(docker version --format '{{.Server.Version}}' 2> /dev/null || true)
    if [ "${version%%.*}" -ge 25 ] 2> /dev/null && docker compose version > /dev/null 2>&1; then
        note "Docker $version is there."
        return
    fi
    # The packages of Docker itself, as https://docs.docker.com/engine/install/ describes it
    local suite=${UBUNTU_CODENAME:-$VERSION_CODENAME}
    if ! grep --quiet --recursive download.docker.com /etc/apt/sources.list.d /etc/apt/sources.list 2> /dev/null; then
        install -m 0755 -d /etc/apt/keyrings
        curl -fsSL "https://download.docker.com/linux/$ID/gpg" -o /etc/apt/keyrings/docker.asc
        chmod a+r /etc/apt/keyrings/docker.asc
        cat > /etc/apt/sources.list.d/docker.sources << EOT
Types: deb
URIs: https://download.docker.com/linux/$ID
Suites: $suite
Components: stable
Signed-By: /etc/apt/keyrings/docker.asc
EOT
    fi
    packages update
    packages install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
    systemctl enable --quiet --now docker
    note "Docker $(docker version --format '{{.Server.Version}}') is installed."
}

install_programs() {
    step "Installing Docker and a few programs"
    packages update
    packages install -y ca-certificates curl git iproute2 openssl python3
    install_docker
}

# The files of the option --certificate, also later to replace them
take_certificate() {
    [ -n "$certificate" ] || return 0
    install -d -m 0755 "$directory/deploy/tls"
    install -m 0644 "$certificate/fullchain.pem" "$directory/deploy/tls/"
    install -m 0600 "$certificate/privkey.pem" "$directory/deploy/tls/"
}

get_program() {
    if [ ! -d "$directory/.git" ]; then
        git clone --quiet --branch "$branch" "$repository" "$directory"
        git -C "$directory" checkout --quiet --detach
    elif [ ! -e /var/lib/neuroptra/installed ]; then
        # An installation that was not finished takes the newest version
        git -C "$directory" fetch --quiet origin "$branch"
        git -C "$directory" checkout --quiet --detach FETCH_HEAD
    fi
    note "NeurOptra, version $(git -C "$directory" rev-parse --short HEAD), is in $directory."
}

# ------------------------------------------------------------------------------------------------- start

start() {
    step "Building and starting NeurOptra. This takes 5 to 15 minutes."
    compose build --pull || fail "NeurOptra could not be built, see above. Run this script again to repeat it."
    compose pull --ignore-buildable || fail "a part of NeurOptra could not be downloaded, see above. Run this script again."
    note "Starting ..."
    "$directory/deploy/neuroptra" restart || {
        compose logs --tail 20
        fail "a part of NeurOptra does not start, see above. Run this script again when the reason is gone."
    }
    mkdir -p /var/lib/neuroptra
    touch /var/lib/neuroptra/installed
    "$directory/deploy/neuroptra" set-up
}

has_administrator() {
    local count
    count=$(compose exec -T db psql --username postgres --dbname neuroptra --no-align --tuples-only \
        --command "SELECT count(*) FROM users WHERE role = 'admin'" < /dev/null)
    [ "$count" -gt 0 ]
}

create_administrator() {
    if has_administrator; then return; fi
    step "Creating the account of the first administrator"
    if [ -z "$admin_email" ]; then
        ask admin_name "First and last name"
        ask_email admin_email "Email address, for signing in"
        ask institution "Name of the institution or practice"
        ask_password
    fi
    until printf '%s\n' "$password" | compose exec -T api neuroptra create-admin --password-stdin \
        --email "$admin_email" --name "$admin_name" --institution "$institution"; do
        ask admin_name "First and last name" "$admin_name"
        ask_email admin_email "Email address, for signing in" "$admin_email"
        ask institution "Name of the institution or practice" "$institution"
        ask_password
    done
}

add_mail() {
    step "Mail"
    ask_mail
    [ -n "$smtp_host" ] || return 0
    draft=$directory/deploy/.env.draft
    (umask 077 && cp "$directory/deploy/.env" "$draft" && chmod 600 "$draft")
    put_mail
    mv "$draft" "$directory/deploy/.env"
    "$directory/deploy/neuroptra" restart
}

try_mail() {
    [ -n "$smtp_host" ] || return 0
    local address=$admin_email
    [ -n "$address" ] || ask_email address "Address for a test message"
    step "Sending a test message to $address"
    compose exec -T api neuroptra test-email "$address" \
        || note "Correct the settings NEUROPTRA_SMTP_... in $directory/deploy/.env, then: sudo neuroptra restart"
}

finish() {
    local name
    name=$(sed -n 's/^SERVER_NAME=//p' "$directory/deploy/.env")
    step "NeurOptra is installed"
    "$directory/deploy/neuroptra" status || true
    cat << EOT

  Open https://$name and sign in.

  Do this now: show the two keys of this server and keep them in a safe place outside of it, such as a
  password manager. Without NEUROPTRA_MASTER_KEY no image can ever be read again, not even from a backup.

      sudo grep _KEY= $directory/deploy/.env

  New versions are installed by themselves. Every night a backup goes to /var/backups/neuroptra on this
  server. Copy it to another place as well. How everything is going: sudo neuroptra
  Before other people use it, read "Before people use it" in docs/DEPLOYMENT.md.

  NeurOptra is for research and education. It is not a medical device.
EOT
}

main() {
    while [ $# -gt 0 ]; do
        case $1 in
            --branch) branch=${2-} ;;
            --repository) repository=${2-} ;;
            --directory) directory=${2-} ;;
            --certificate) certificate=${2-} ;;
            *) fail "there is no option $1." ;;
        esac
        shift 2 || fail "the last option has no value."
    done
    step "NeurOptra"
    check_machine
    if [ -n "$certificate" ]; then
        [ -s "$certificate/privkey.pem" ] || fail "there is no file privkey.pem in $certificate."
        openssl x509 -noout -checkend 0 -in "$certificate/fullchain.pem" > /dev/null 2>&1 \
            || fail "$certificate/fullchain.pem is not there or not valid now."
    fi
    if [ -f "$directory/deploy/.env" ]; then
        note "There is an installation in $directory. Its keys, settings and data stay as they are."
        install_programs
        get_program
        take_certificate
        start
        create_administrator
        if ! grep --quiet '^NEUROPTRA_SMTP_HOST=.' "$directory/deploy/.env"; then add_mail; fi
    else
        if docker volume inspect neuroptra_database > /dev/null 2>&1; then
            fail "there is data of an earlier installation on this server, but its keys and passwords in
$directory/deploy/.env are gone. Put that file back. Only if you do not need the data any more, delete it:
docker volume ls --quiet --filter name=neuroptra_"
        fi
        ask_all
        install_programs
        get_program
        write_settings
        take_certificate
        start
        create_administrator
    fi
    if grep --quiet '^CERTIFICATE=automatic' "$directory/deploy/.env"; then
        step "Getting the certificate"
        "$directory/deploy/neuroptra" certificate || true
    fi
    try_mail
    finish
}

# Read completely before it starts
main "$@"
exit
