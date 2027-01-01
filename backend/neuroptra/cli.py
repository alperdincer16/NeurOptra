"""Administration from the command line: ``python -m neuroptra.cli <command>``.

Run it where the API runs and with the same environment variables. Results go to the standard
output, errors and log messages to the standard error output. The exit status is 0 when all is
well, 1 when something failed or was found to be wrong, and 2 for a wrong configuration or a
mistake in the command.
"""

from __future__ import annotations

import argparse
import getpass
import smtplib
import socket
import ssl
import sys
from collections.abc import Callable, Iterator, Sequence
from contextlib import contextmanager
from typing import Any
from urllib.parse import urlsplit

from alembic.util import CommandError as MigrationError
from pydantic import TypeAdapter, ValidationError
from sqlalchemy import make_url
from sqlalchemy.exc import DBAPIError

from neuroptra import __version__, audit, engine, logs, migrations
from neuroptra.config import (
    ConfigurationError,
    Settings,
    generate_master_key,
    generate_secret_key,
    load_settings,
)
from neuroptra.errors import ApiError
from neuroptra.imaging.types import ImagingError
from neuroptra.jobs import maintenance
from neuroptra.mailer import SmtpMailer
from neuroptra.readiness import OK, PENDING, check_services
from neuroptra.runtime import Runtime
from neuroptra.schemas.accounts import Email
from neuroptra.schemas.common import Name, PersonName
from neuroptra.schemas.plans import ModelInfo
from neuroptra.security.keys import SealError, UnknownKeyError
from neuroptra.security.rotation import rotate_master_key
from neuroptra.services import accounts

PROGRAM = "python -m neuroptra.cli"
_MIGRATE = f"The database schema is not up to date. Run: {PROGRAM} migrate"


class CommandError(Exception):
    """The command cannot do what was asked. The message says why."""


# ----------------------------------------------------------------------------------- helpers


@contextmanager
def _runtime(*, current: bool = True) -> Iterator[Runtime]:
    """The same parts the API is made of. ``current``: the command needs an up-to-date schema."""
    settings = load_settings()
    readable = "text" if settings.log_format == "auto" else settings.log_format
    logs.configure(settings.model_copy(update={"log_format": readable}))
    rt = Runtime(settings)
    try:
        if current and settings.env == "development":
            migrations.upgrade(rt.db)  # as the server does
        elif current:
            with rt.db.read() as db:
                if not migrations.is_current(db):
                    raise CommandError(_MIGRATE)
        yield rt
    finally:
        rt.close()


def _checked(kind: Any, value: str, what: str) -> str:
    try:
        checked: str = TypeAdapter(kind).validate_python(value)
    except ValidationError as exc:
        reason = exc.errors()[0]["msg"].removeprefix("Value error, ").rstrip(".")
        raise CommandError(f"{what}: {reason}.") from None
    return checked


def _new_password(*, from_stdin: bool) -> str:
    if from_stdin:
        return sys.stdin.readline().rstrip("\r\n")
    if not sys.stdin.isatty():
        raise CommandError("There is no terminal to ask for the password. Use --password-stdin.")
    password = getpass.getpass("Password: ")
    if getpass.getpass("Repeat the password: ") != password:
        raise CommandError("The two passwords are different. Nothing was changed.")
    return password


def _count(number: int, one: str, many: str) -> str:
    return f"{number:,} {one if number == 1 else many}"


# ------------------------------------------------------------------------------ configuration


def _generate_keys(_: argparse.Namespace) -> int:
    print(f"NEUROPTRA_SECRET_KEY={generate_secret_key()}")
    print(f"NEUROPTRA_MASTER_KEY={generate_master_key()}")
    print(
        "Keep a copy of the master key apart from the backups. Without it no case can be read again.",
        file=sys.stderr,
    )
    return 0


def _places(settings: Settings) -> dict[str, str]:
    """Where everything is, without the passwords."""
    storage = f"local directory {settings.local_storage_dir}"
    if settings.storage_backend == "s3":
        storage = f"bucket {settings.s3_bucket} at {settings.s3_endpoint_url or 'Amazon S3'}"
    queue = settings.job_backend
    if settings.job_backend == "celery":
        redis = urlsplit(settings.redis_url.get_secret_value())
        queue = f"celery, Redis at {redis.hostname}:{redis.port or 6379}"
    return {
        "database": make_url(settings.sqlalchemy_url).render_as_string(hide_password=True),
        "storage": storage,
        "queue": queue,
    }


def _list_models(settings: Settings, rows: list[tuple[str, str, str]]) -> str | None:
    """Adds the installed AI models to the list. Returns a warning when some of them do not work."""
    try:
        models = [ModelInfo.model_validate(entry) for entry in engine.model_registry()]
    except ImagingError:
        rows.append(("AI models", "unknown", ""))
        return "The AI models cannot be listed, because a part of NeurOptra is missing."
    if not models:
        place = f"none in {settings.models_dir}" if settings.models_dir else "none installed"
        rows.append(("AI models", place, ""))
    for number, model in enumerate(models):
        name = f"{model.name} {model.version}".rstrip()  # a damaged description has no version
        state = "ok" if model.available else "not usable"
        rows.append(("" if number else "AI models", f"{name}  [{state}]  {model.reason}".rstrip(), ""))
    if unusable := sum(not model.available for model in models):
        return f"{unusable} of {len(models)} AI models cannot be used. The list above says why."
    return None


def _count_workers(rt: Runtime, rows: list[tuple[str, str, str]]) -> str | None:
    """Adds the number of workers to the list. Returns a warning when there is none."""
    try:
        workers = rt.runner.backend.workers()
    except Exception:  # the check of the queue has said why
        return None
    if workers is None:
        return None
    rows.append(("Workers", str(workers), ""))
    if workers:
        return None
    return "No background worker answers. Imports and other jobs wait until one is started."


def _check_config(_: argparse.Namespace) -> int:
    with _runtime(current=False) as rt:
        settings, states = rt.settings, check_services(rt)
        rows = [("Environment", settings.env, ""), ("Address", settings.public_origin, "")]
        titles = {"database": "Database", "storage": "File storage", "queue": "Background jobs"}
        for name, place in _places(settings).items():
            rows.append((titles[name], place, states[name].word))
        warnings = [_count_workers(rt, rows)]
        if settings.smtp_configured:
            mail = f"{settings.smtp_host}:{settings.smtp_port}, {settings.smtp_security}"
        elif settings.dev_outbox_enabled:
            mail = "not sent, but shown at /api/dev/outbox"
        else:
            mail = "not configured, so nobody can register or reset a password"
        rows.append(("Email", mail, ""))
        rows.append(("Master key", rt.master_keys.current_id, ""))
        if settings.trusted_proxies:
            rows.append(("Trusted proxies", settings.trusted_proxies, ""))
        warnings.append(_list_models(settings, rows))
    for title, value, word in rows:
        print(f"{title:<17}{value}{f'  [{word}]' if word else ''}")
    for name, state in states.items():
        if state.error is not None:
            print(f"\nThe {titles[name].lower()} cannot be used: {_reason(state.error)}", file=sys.stderr)
    if states["database"].word == PENDING:
        print(f"\n{_MIGRATE}", file=sys.stderr)
    for warning in filter(None, warnings):  # not an error, so the exit status stays the same
        print(f"\nWarning: {warning}", file=sys.stderr)
    return 0 if all(state.word == OK for state in states.values()) else 1


def _migrate(_: argparse.Namespace) -> int:
    with _runtime(current=False) as rt:
        migrations.upgrade(rt.db)
    print("The database schema is up to date.")
    return 0


def _test_email(arguments: argparse.Namespace) -> int:
    address = _checked(Email, arguments.address, "Address")
    with _runtime(current=False) as rt:
        if not isinstance(rt.mailer, SmtpMailer):
            raise CommandError("No mail server is configured. Set NEUROPTRA_SMTP_HOST.")
        try:
            rt.mailer.send_now(rt.messages.test(address))
        except (OSError, smtplib.SMTPException) as exc:
            raise CommandError(_why_no_mail(rt.settings, exc)) from None
    print(f"The mail server accepted a message to {address}.")
    return 0


# ---------------------------------------------------------------------------------- accounts


def _create_admin(arguments: argparse.Namespace) -> int:
    email = _checked(Email, arguments.email, "Email")
    full_name = _checked(PersonName, arguments.name, "Name")
    name = arguments.institution and _checked(Name, arguments.institution, "Institution")
    with _runtime() as rt:
        password = _new_password(from_stdin=arguments.password_stdin)
        with rt.db.write() as db:
            try:
                user = accounts.create_admin(
                    rt,
                    db,
                    email=email,
                    full_name=full_name,
                    password=password,
                    institution_name=name,
                    institution_id=arguments.institution_id,
                    same_name=arguments.same_name,
                )
            except ApiError as exc:
                if exc.code == "institution_exists":
                    raise CommandError(
                        f"{exc.detail} Use --institution-id to add the account to it, or --same-name to "
                        "create another institution with this name."
                    ) from None
                raise
            assert user.institution is not None
            place = f"{user.institution.name} (id {user.institution.id})"
        print(f"{email} is now an administrator of {place} and can sign in.")
    return 0


def _reset_mfa(arguments: argparse.Namespace) -> int:
    email = _checked(Email, arguments.email, "Email")
    with _runtime() as rt, rt.db.write() as db:
        changed = accounts.reset_second_factor(rt, db, email)
    if changed:
        print(f"Two-factor authentication of {email} is turned off and all devices are signed out.")
    else:
        print(f"Two-factor authentication of {email} was not turned on. Nothing was changed.")
    return 0


def _reset_password(arguments: argparse.Namespace) -> int:
    email = _checked(Email, arguments.email, "Email")
    with _runtime() as rt:
        password = _new_password(from_stdin=arguments.password_stdin)
        with rt.db.write() as db:
            accounts.replace_password(rt, db, email, password)
    print(f"{email} has a new password. All devices are signed out.")
    return 0


# ------------------------------------------------------------------------------ patient data


def _rotate_master_key(_: argparse.Namespace) -> int:
    with _runtime() as rt:
        done, current = rotate_master_key(rt), rt.master_keys.current_id
    cases = _count(done.cases, "case", "cases")
    factors = _count(done.second_factors, "second factor", "second factors")
    print(f"Moved {cases} and {factors} to master key {current}. Everything uses this key now.")
    print(
        "If the API or a worker still runs with the earlier configuration, restart it and repeat this "
        "command.\nKeep the earlier key as long as you keep backups from before the change."
    )
    return 0


def _retention(arguments: argparse.Namespace) -> int:
    with _runtime() as rt:
        due = maintenance.retention(rt, dry_run=arguments.dry_run)
    # Case identifiers can point to a patient, so the output has only the id
    for case_id, _, days in due:
        print(
            f"{'would delete' if arguments.dry_run else 'deleted'}  {case_id}  ({days} days after archiving)"
        )
    print(f"{_count(len(due), 'case', 'cases')} past the retention period.")
    return 0


def _verify_audit(_: argparse.Namespace) -> int:
    broken = 0
    with _runtime() as rt:
        with rt.db.read() as db:
            chains = audit.all_chains(db)
        for chain, name in chains:
            result = audit.verify(rt.db, rt.signing_keys, chain)
            entries = _count(result.checked, "entry", "entries")
            if result.ok:
                print(f"intact  {name}: {entries}")
            else:
                broken += 1
                print(f"BROKEN  {name} (chain {chain}): entry {result.first_broken_id}. {result.problem}")
    print(f"{_count(len(chains), 'chain', 'chains')} checked, {broken} broken.")
    return 1 if broken else 0


def _cleanup(_: argparse.Namespace) -> int:
    with _runtime() as rt:
        failed = maintenance.cleanup(rt)
    if failed:
        raise CommandError(f"These steps failed, see the log above: {', '.join(failed)}.")
    print("Removed: expired uploads, sessions and links, files without a case, deleted models no plan shows.")
    return 0


# ------------------------------------------------------------------------------------- start


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog=PROGRAM, description="Administration of a NeurOptra server.")
    parser.add_argument("--version", action="version", version=f"NeurOptra {__version__}")
    commands = parser.add_subparsers(title="commands", metavar="<command>", required=True)

    def add(name: str, run: Callable[[argparse.Namespace], int], text: str) -> argparse.ArgumentParser:
        command = commands.add_parser(name, help=text, description=f"{text}.")
        command.set_defaults(run=run)
        return command

    add("generate-keys", _generate_keys, "Print a new secret key and a new master key")
    add("check-config", _check_config, "Check the configuration and whether every service answers")
    add("migrate", _migrate, "Create the database schema or bring it up to date")
    email = add("test-email", _test_email, "Send a test message through the configured mail server")
    email.add_argument("address", help="who gets it")

    admin = add("create-admin", _create_admin, "Create an account that administers an institution")
    admin.add_argument("--email", required=True)
    admin.add_argument("--name", required=True, help="full name of the person")
    place = admin.add_mutually_exclusive_group(required=True)
    place.add_argument("--institution", metavar="NAME", help="create an institution with this name")
    place.add_argument("--institution-id", metavar="ID", help="join an institution that exists")
    admin.add_argument("--same-name", action="store_true", help="allow a second institution with this name")
    admin.add_argument("--password-stdin", action="store_true", help="read the password from the input")
    reset = add("reset-mfa", _reset_mfa, "Turn off the second factor of somebody who lost it")
    reset.add_argument("email")
    forgotten = add("reset-password", _reset_password, "Give a new password to somebody who forgot it")
    forgotten.add_argument("email")
    forgotten.add_argument("--password-stdin", action="store_true", help="read the password from the input")

    add("rotate-master-key", _rotate_master_key, "Move all case keys to the current master key")
    retention = add("retention", _retention, "Delete archived cases past their retention period")
    retention.add_argument("--dry-run", action="store_true", help="only list them")
    add("verify-audit", _verify_audit, "Check that nobody changed the audit trail")
    add("cleanup", _cleanup, "Remove what has expired now instead of within the next hour")
    return parser


def _why_no_mail(settings: Settings, error: Exception) -> str:
    """Why a test message was not taken, and which setting to look at."""
    host, port = settings.smtp_host, settings.smtp_port
    ways = "Port 587 needs NEUROPTRA_SMTP_SECURITY=starttls, port 465 needs tls."
    if isinstance(error, socket.gaierror):
        return f"No server with the name {host} was found."
    if isinstance(error, smtplib.SMTPAuthenticationError):
        return f"{host} does not accept the user name or the password: {_reason(error)}"
    if isinstance(error, ssl.SSLCertVerificationError):
        return f"The certificate of {host} is not valid for this name: {error.verify_message}"
    if isinstance(error, ssl.SSLError | smtplib.SMTPNotSupportedError):
        return f"{host} does not encrypt in the expected way on port {port}. {ways}"
    if isinstance(error, smtplib.SMTPServerDisconnected):
        return f"{host} ended the connection on port {port}. {ways}"
    if isinstance(error, smtplib.SMTPException):
        return f"The mail server did not take the message: {_reason(error)}"
    return f"{host} does not answer on port {port}. {ways} Some providers block the ports for mail."


def _reason(error: BaseException) -> str:
    """The first line of a technical message. Database drivers append the statement."""
    cause = error.orig if isinstance(error, DBAPIError) and error.orig is not None else error
    if isinstance(cause, smtplib.SMTPResponseException):
        answer = cause.smtp_error
        text = answer.decode(errors="replace") if isinstance(answer, bytes) else str(answer)
        return f"{cause.smtp_code} {text}".strip()
    lines = str(cause).strip().splitlines()
    return lines[0].strip() if lines else type(cause).__name__


def main(arguments: Sequence[str] | None = None) -> int:
    chosen = _parser().parse_args(arguments)
    try:
        status: int = chosen.run(chosen)
    except ConfigurationError as exc:
        print(exc, file=sys.stderr)
        return 2
    except ApiError as exc:
        problem = exc.detail
    except (CommandError, UnknownKeyError, SealError, OSError) as exc:
        problem = str(exc)
    except MigrationError as exc:
        problem = (
            f"The schema cannot be brought up to date: {exc}. Does the database belong to a newer version?"
        )
    except DBAPIError as exc:
        problem = f"The database refused: {_reason(exc)}"
    except KeyboardInterrupt:
        problem = "Interrupted."
    else:
        return status
    print(problem, file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
