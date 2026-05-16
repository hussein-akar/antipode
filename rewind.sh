#!/usr/bin/env bash
# Ages the local world by N days (default 35) — the time machine for demos that need a waiting
# period to have elapsed. The statutory clocks (registeredAt + 1 month + 1 day, hold maturity)
# are deliberately not configurable, so elapsed time is simulated by rewinding every past-anchored
# timestamp instead: a world where everything happened N days earlier is indistinguishable from a
# world where N days have passed.
#
#   ./rewind.sh        # rewind 35 days: past the waiting period, holds matured, reviews due
#   ./rewind.sh 1      # rewind 1 day: "the next day", for watching daily accrual get frozen
#
#   ./rewind.sh 35 --customer    <uuid>   # only that customer's world; everyone else's clock stands
#   ./rewind.sh 35 --claim <uuid>   # the same, reached by case: resolved to its customer first,
#                                         # because a pool covers the sum of what that customer owes
#
# The statements live in rewind.sql, which `POST /__admin/rewind` (the console button) reads too —
# one file, so the two ways of doing this cannot drift apart. This one runs it through the container's
# own psql, which needs nothing installed here; the console's runs it over the wire from the mock
# server, which cannot reach docker.
#
# Local dev only. It mutates the compose Postgres in place; POST /__admin/reset does not undo it —
# drop and recreate the stack for a clean slate.
set -euo pipefail

# Both ids are substituted into SQL, so this is the guard that keeps them from being anything else.
is_uuid() {
  printf '%s' "$1" | grep -Eq '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
}

usage() { echo "usage: $0 [days] [--customer <uuid> | --claim <uuid>]" >&2; exit 1; }

DAYS=35
CUSTOMER=""
CLAIM=""
case "${1:-}" in ('') ;; (*[!0-9]*) ;; (*) DAYS="$1"; shift;; esac
while [ $# -gt 0 ]; do
  case "$1" in
    (--customer) CUSTOMER="${2:-}"; shift 2 || usage;;
    (--claim) CLAIM="${2:-}"; shift 2 || usage;;
    (*) usage;;
  esac
done
case "$DAYS" in (*[!0-9]*|'') usage;; esac
[ -n "$CUSTOMER" ] && [ -n "$CLAIM" ] && { echo "pass --customer or --claim, not both" >&2; exit 1; }

CONTAINER="${POSTGRES_CONTAINER:-myservice-postgres-1}"
SQL_FILE="$(dirname "$0")/rewind.sql"
PSQL="docker exec -i $CONTAINER psql -q -U myuser -d mydatabase"

# A claim id is only a way of naming its customer — the pool it belongs to is theirs, not the
# case's. Resolved here so the SQL below never has to know the difference.
if [ -n "$CLAIM" ]; then
  is_uuid "$CLAIM" || { echo "--claim must be a UUID" >&2; exit 1; }
  CUSTOMER="$($PSQL -t -A -c "SELECT customer_id FROM claims WHERE id = '$CLAIM'" | tr -d '[:space:]')"
  [ -n "$CUSTOMER" ] || { echo "no claim $CLAIM, or it has no customer yet" >&2; exit 1; }
  echo "claim $CLAIM belongs to customer $CUSTOMER"
fi

if [ -n "$CUSTOMER" ]; then
  is_uuid "$CUSTOMER" || { echo "--customer must be a UUID" >&2; exit 1; }
  SCOPE="customer_id = '$CUSTOMER'"
  WHOSE=" for customer $CUSTOMER"
else
  SCOPE="TRUE"
  WHOSE=""
fi

sed -e "s/@DAYS@/${DAYS}/g" -e "s/@SCOPE@/${SCOPE}/g" "$SQL_FILE" | $PSQL

echo "rewound ${DAYS} day(s)${WHOSE} — the review sweep (every 10 min) and the payout run pick it up on their next tick"
