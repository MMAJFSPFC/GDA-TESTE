#!/bin/sh
set -eu
umask 077
cd "$(dirname "$0")/.."
mkdir -p backups
chmod 700 backups
destination="backups/gda-$(date -u +%Y%m%dT%H%M%SZ).dump"
temporary="$destination.partial"
trap 'rm -f "$temporary"' EXIT
docker compose --env-file ops/.env -f ops/compose.yaml exec -T postgres sh -c \
  'PGPASSWORD="$GDA_APP_PASSWORD" pg_dump -h 127.0.0.1 -U gda_app -d gda -Fc' > "$temporary"
test -s "$temporary"
docker compose --env-file ops/.env -f ops/compose.yaml exec -T postgres pg_restore --list < "$temporary" > /dev/null
mv "$temporary" "$destination"
printf 'Backup criado e catálogo verificado: %s\n' "$destination"
