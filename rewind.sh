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
# What moves, and why it is exactly these:
#   - orders.payload registeredAt        -> the forecast payout date and the notification gate
#   - orders.payload claim.interest.startDate -> accrued-to-today grows by N days of interest
#   - reservation_entries acquired_at / matures_at   -> frozen money matures, so the payout run tries to pay
#   - reservation_reviews next_review_at  -> scheduled reviews come N days closer (and fall due)
#   - reservation_pools watched_since              -> the deposit-watching window ages, so provable rest
#                                                 (a tracked decision) starts proving: past-forecast freezes and the
#                                                 true-up button mature instantly on old balance
#   - reservation_receipts value_date      -> young deposits age toward rested
# Payment value dates are left alone: they only exist once a payout executed, and rewinding an
# executed payment would rewrite history rather than age it.
#
# Local dev only. It mutates the compose Postgres in place; POST /__admin/reset does not undo it —
# drop and recreate the stack for a clean slate.
set -euo pipefail

DAYS="${1:-35}"
case "$DAYS" in (*[!0-9]*|'') echo "usage: $0 [days]" >&2; exit 1;; esac

CONTAINER="${POSTGRES_CONTAINER:-myservice-postgres-1}"

docker exec -i "$CONTAINER" psql -q -U myuser -d mydatabase <<SQL
UPDATE claims SET payload =
  jsonb_set(
    CASE WHEN payload #>> '{claim,interest,startDate}' IS NOT NULL
      THEN jsonb_set(payload, '{claim,interest,startDate}',
             to_jsonb(to_char((payload #>> '{claim,interest,startDate}')::date - ${DAYS}, 'YYYY-MM-DD')))
      ELSE payload END,
    '{registeredAt}',
    to_jsonb(to_char(((payload ->> 'registeredAt')::timestamptz - interval '${DAYS} days') AT TIME ZONE 'UTC',
                     'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))
  );

UPDATE reservation_entries
SET acquired_at = acquired_at - interval '${DAYS} days',
    matures_at  = matures_at  - interval '${DAYS} days';

UPDATE reservation_reviews
SET next_review_at = next_review_at - interval '${DAYS} days',
    scheduled_at   = scheduled_at   - interval '${DAYS} days';

UPDATE reservation_pools
SET watched_since = watched_since - interval '${DAYS} days';

UPDATE reservation_receipts
SET value_date  = value_date  - interval '${DAYS} days',
    recorded_at = recorded_at - interval '${DAYS} days';

SELECT count(*) AS claims_rewound FROM claims;
SELECT count(*) FILTER (WHERE matures_at <= now()) AS holds_now_matured FROM reservation_entries;
SELECT count(*) FILTER (WHERE next_review_at <= now()) AS reviews_now_due FROM reservation_reviews;
SQL

echo "rewound ${DAYS} day(s) — the review sweep (every 10 min) and the payout run pick it up on their next tick"
