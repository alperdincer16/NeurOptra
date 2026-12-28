# The API, the background workers and the command line of NeurOptra, in one image.
#
#   docker build -t neuroptra-api -f deploy/api.Dockerfile backend
#
# It contains no keys, no passwords and no settings of an installation. They come from the
# environment of the container, see docker-compose.yml and docs/DEPLOYMENT.md.

FROM python:3.13-slim-trixie AS build
ENV PIP_DISABLE_PIP_VERSION_CHECK=1 PIP_NO_CACHE_DIR=1 PIP_ROOT_USER_ACTION=ignore
RUN python -m venv --without-pip /opt/neuroptra
WORKDIR /src
# The libraries change less often than the program, so they get a layer of their own. The lock file
# names exact versions with their checksums. Nothing is compiled here.
COPY requirements.lock ./
RUN pip --python /opt/neuroptra/bin/python install --require-hashes --only-binary :all: -r requirements.lock
COPY pyproject.toml ./
COPY neuroptra ./neuroptra
RUN pip --python /opt/neuroptra/bin/python install --no-deps .

FROM python:3.13-slim-trixie
RUN groupadd --gid 10001 neuroptra \
 && useradd --uid 10001 --gid neuroptra --no-create-home --home-dir /var/lib/neuroptra \
      --shell /usr/sbin/nologin neuroptra \
 && install -d -m 0700 -o neuroptra -g neuroptra \
      /var/lib/neuroptra /var/lib/neuroptra/storage /var/lib/neuroptra/work
COPY --from=build /opt/neuroptra /opt/neuroptra
# An empty NEUROPTRA_ENV_FILE means: read no .env file, whatever directory this runs in.
ENV PATH=/opt/neuroptra/bin:$PATH \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    NEUROPTRA_ENV=production \
    NEUROPTRA_ENV_FILE= \
    NEUROPTRA_WORK_DIR=/var/lib/neuroptra/work
WORKDIR /var/lib/neuroptra
USER neuroptra
EXPOSE 8000
# The client's address is taken from X-Forwarded-For by NeurOptra itself (NEUROPTRA_TRUSTED_PROXIES),
# not by the web server. Connections stay open longer here than in the reverse proxy, so that the
# proxy never sends a request into one that is being closed.
CMD ["uvicorn", "neuroptra.main:app", "--host", "0.0.0.0", "--port", "8000", \
     "--no-server-header", "--no-proxy-headers", \
     "--timeout-keep-alive", "75", "--timeout-graceful-shutdown", "20"]
