"""Email through a real SMTP conversation."""

from __future__ import annotations

import smtplib
import ssl

import pytest
from conftest import test_settings
from fake_smtp import certificate, mail_server

from neuroptra import mailer
from neuroptra.db import Database
from neuroptra.mailer import Messages, SmtpMailer, create_mailer


@pytest.fixture
def post(database_url, tmp_path):
    """Creates a mailer the way the application does."""

    def create(port: int, security: str) -> SmtpMailer:
        values = {"smtp_host": "localhost", "smtp_port": port, "smtp_security": security}
        settings = test_settings(database_url, tmp_path, mail_from="NeurOptra <robot@example.org>", **values)
        created = create_mailer(settings, Database(database_url))
        assert isinstance(created, SmtpMailer)
        return created

    return create


def test_a_message_arrives_as_written(post):
    letter = Messages("https://plan.example.org").verify_address("ada@example.org", "a-token", 48)
    with mail_server() as server:
        sender = post(server.port, "none")
        sender.send(letter)
        sender.close()  # waits for the delivery in the background
    [message] = server.messages
    assert message["To"] == "ada@example.org" and message["From"] == "NeurOptra <robot@example.org>"
    assert message["Subject"] == letter.subject and message["Auto-Submitted"] == "auto-generated"
    assert message["Message-ID"].endswith("@example.org>") and message["Date"]
    assert "https://plan.example.org/verify-email?token=a-token" in message.get_content()


def test_the_connection_is_encrypted_and_the_server_checked(post, tmp_path, monkeypatch):
    identity = certificate(tmp_path)
    letter = Messages("https://plan.example.org").test("ada@example.org")
    with mail_server(identity) as server:
        sender = post(server.port, "starttls")
        with pytest.raises(ssl.SSLCertVerificationError):  # nobody vouches for this certificate
            sender.send_now(letter)
        assert server.messages == []
        monkeypatch.setenv("SSL_CERT_FILE", str(identity))
        sender.send_now(letter)
        assert server.encrypted == [True] and len(server.messages) == 1
    with mail_server() as plain:  # somebody in between removed the offer to encrypt
        with pytest.raises(smtplib.SMTPNotSupportedError):
            post(plain.port, "starttls").send_now(letter)
        assert plain.messages == []


def test_a_temporary_problem_is_overcome(post, monkeypatch):
    pauses = []
    letter = Messages("https://plan.example.org").test("ada@example.org")
    with mail_server() as server:

        def pause(seconds: float) -> None:
            pauses.append(seconds)
            server.refuse = None

        monkeypatch.setattr(mailer.time, "sleep", pause)
        server.refuse = b"451 try again later"
        sender = post(server.port, "none")
        sender.send(letter)
        sender.close()
    assert pauses == [2.0] and len(server.messages) == 1
