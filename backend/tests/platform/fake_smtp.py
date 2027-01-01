"""A mail server for tests that speaks as much SMTP as the mailer needs, with STARTTLS."""

from __future__ import annotations

import socketserver
import ssl
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import timedelta
from email import message_from_bytes, policy
from email.message import EmailMessage
from pathlib import Path
from threading import Thread

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID

from neuroptra import clock


def certificate(directory: Path) -> Path:
    """A certificate for "localhost" that only those trust who are told to, with its key."""
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "localhost")])
    now = clock.utcnow()
    builder = x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
    builder = builder.serial_number(1).not_valid_before(now - timedelta(days=1))
    builder = builder.not_valid_after(now + timedelta(days=1))
    builder = builder.add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
    builder = builder.add_extension(x509.SubjectAlternativeName([x509.DNSName("localhost")]), critical=False)
    path = directory / "mail.pem"
    path.write_bytes(
        key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
        + builder.sign(key, hashes.SHA256()).public_bytes(serialization.Encoding.PEM)
    )
    return path


class MailServer(socketserver.ThreadingTCPServer):
    daemon_threads = True

    def __init__(self, identity: Path | None) -> None:
        super().__init__(("localhost", 0), _Conversation)
        self.port: int = self.server_address[1]
        self.messages: list[EmailMessage] = []
        self.encrypted: list[bool] = []
        self.refuse: bytes | None = None  # the answer to every recipient, if it is a refusal
        self.refuse_login: bytes | None = None  # with it, the server asks for a password and accepts none
        self.tls: ssl.SSLContext | None = None
        if identity is not None:
            self.tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            self.tls.load_cert_chain(identity)


class _Conversation(socketserver.StreamRequestHandler):
    server: MailServer

    def handle(self) -> None:
        secure = False
        self.wfile.write(b"220 localhost ready\r\n")
        while line := self.rfile.readline():
            command = line.split()[0].upper() if line.split() else b""
            if command == b"EHLO":
                offers = b"250-STARTTLS\r\n" if self.server.tls and not secure else b""
                offers += b"250-AUTH PLAIN\r\n" if self.server.refuse_login else b""
                self.wfile.write(b"250-localhost\r\n" + offers + b"250 8BITMIME\r\n")
            elif command == b"STARTTLS" and self.server.tls:
                self.wfile.write(b"220 go ahead\r\n")
                try:
                    self.connection = self.server.tls.wrap_socket(self.connection, server_side=True)
                except OSError:
                    return  # the client does not trust the certificate
                self.setup()
                secure = True
            elif command == b"AUTH" and self.server.refuse_login:
                self.wfile.write(self.server.refuse_login + b"\r\n")
            elif command == b"RCPT" and self.server.refuse:
                self.wfile.write(self.server.refuse + b"\r\n")
            elif command == b"DATA":
                self.wfile.write(b"354 go ahead\r\n")
                self.server.messages.append(self._message())
                self.server.encrypted.append(secure)
                self.wfile.write(b"250 queued\r\n")
            elif command == b"QUIT":
                self.wfile.write(b"221 bye\r\n")
                return
            else:
                self.wfile.write(b"250 ok\r\n")

    def setup(self) -> None:
        self.connection = getattr(self, "connection", self.request)
        self.rfile = self.connection.makefile("rb", self.rbufsize)
        self.wfile = socketserver._SocketWriter(self.connection)  # type: ignore[attr-defined]

    def finish(self) -> None:
        self.rfile.close()
        self.connection.close()

    def _message(self) -> EmailMessage:
        lines = []
        while (line := self.rfile.readline()) != b".\r\n":
            lines.append(line[1:] if line.startswith(b"..") else line)
        message = message_from_bytes(b"".join(lines), policy=policy.default)
        assert isinstance(message, EmailMessage)
        return message


@contextmanager
def mail_server(identity: Path | None = None) -> Iterator[MailServer]:
    with MailServer(identity) as server:
        thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        thread.start()
        yield server
        server.shutdown()
        thread.join()
