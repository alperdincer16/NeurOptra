#!/bin/sh
# Runs once, when the database is created for the first time (see docker-compose.yml).
#
# "postgres" owns the tables and runs the migrations. NeurOptra itself signs in as "neuroptra", which
# can read and write rows but not change the schema. That includes the triggers that keep the audit
# trail from being changed.
set -eu

psql --set ON_ERROR_STOP=1 --username postgres --dbname postgres <<'SQL'
\getenv password DATABASE_PASSWORD
ALTER ROLE postgres PASSWORD NULL;
CREATE ROLE neuroptra LOGIN PASSWORD :'password';
CREATE DATABASE neuroptra;
REVOKE ALL ON DATABASE neuroptra FROM PUBLIC;
GRANT CONNECT ON DATABASE neuroptra TO neuroptra;
\connect neuroptra
GRANT USAGE ON SCHEMA public TO neuroptra;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO neuroptra;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO neuroptra;
SQL
