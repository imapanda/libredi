#!/bin/sh
# Creates the database and role of the sftp-gateway service (SFTPGo), apart from Libredi's
# own: SFTPGo creates and upgrades its tables there itself. Runs once, when the data
# directory is first created, and only if SFTPGO_DB_PASSWORD is set. For an existing data
# directory, run the same statements by hand (see docs/sftp-gateway.md).
set -eu

if [ -z "${SFTPGO_DB_PASSWORD:-}" ]; then
  echo "SFTPGO_DB_PASSWORD is not set: no sftpgo database created."
  exit 0
fi

# psql reads the password from its environment: an argument would show it in the list of processes.
export SFTPGO_DB_PASSWORD
psql --set=ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<'SQL'
\getenv password SFTPGO_DB_PASSWORD
create role sftpgo login connection limit 19 password :'password';
alter role sftpgo set idle_in_transaction_session_timeout = '10min';
create database sftpgo owner sftpgo;
revoke all on database sftpgo from public;
SQL
