#!/bin/sh
set -eu
psql --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --set=app_password="$GDA_APP_PASSWORD" --set=ON_ERROR_STOP=1 <<'SQL'
CREATE ROLE gda_app LOGIN PASSWORD :'app_password' NOSUPERUSER NOCREATEDB NOCREATEROLE;
ALTER SCHEMA public OWNER TO gda_app;
GRANT CONNECT, TEMPORARY ON DATABASE gda TO gda_app;
SQL
