-- Ages the local world by @DAYS@ days. Shared by `rewind.sh` (host, through `docker exec psql`) and
-- `POST /__admin/rewind` (Jarfish, through lib/postgres.mjs) so the two can never drift: both read
-- this file and replace the tokens with values they have already validated — @DAYS@ with an integer,
-- @SCOPE@ with either TRUE or `customer_id = '<uuid>'`.
--
-- **Scope is per customer**, not per claim, and every table here carries `customer_id` so it is
-- one predicate throughout. It has to be the customer: a hold pool covers the sum of everything
-- that customer owes, so ageing one claim while its holds and reviews stayed put would age a
-- world that cannot exist. A claim id is resolved to its customer before it gets here.
--
-- What moves, and why it is exactly these:
--   - orders.payload registeredAt             -> the forecast payout date and the notification gate
--   - orders.payload claim.interest.startDate -> accrued-to-today grows by N days of interest
--   - reservation_entries acquired_at / matures_at        -> frozen money matures, so the payout run tries to pay
--   - reservation_reviews next_review_at       -> scheduled reviews come N days closer (and fall due)
--   - reservation_pools watched_since                   -> the deposit-watching window ages, so provable rest
--                                                      (a tracked decision) starts proving: past-forecast freezes and the
--                                                      true-up button mature instantly on old balance
--   - reservation_receipts value_date           -> young deposits age toward rested
-- Payment value dates are left alone: they only exist once a payout executed, and rewinding an
-- executed payment would rewrite history rather than age it.

UPDATE claims SET payload =
  jsonb_set(
    CASE WHEN payload #>> '{claim,interest,startDate}' IS NOT NULL
      THEN jsonb_set(payload, '{claim,interest,startDate}',
             to_jsonb(to_char((payload #>> '{claim,interest,startDate}')::date - @DAYS@, 'YYYY-MM-DD')))
      ELSE payload END,
    '{registeredAt}',
    to_jsonb(to_char(((payload ->> 'registeredAt')::timestamptz - interval '@DAYS@ days') AT TIME ZONE 'UTC',
                     'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))
  )
WHERE @SCOPE@;

UPDATE reservation_entries
SET acquired_at = acquired_at - interval '@DAYS@ days',
    matures_at  = matures_at  - interval '@DAYS@ days'
WHERE @SCOPE@;

UPDATE reservation_reviews
SET next_review_at = next_review_at - interval '@DAYS@ days',
    scheduled_at   = scheduled_at   - interval '@DAYS@ days'
WHERE @SCOPE@;

UPDATE reservation_pools
SET watched_since = watched_since - interval '@DAYS@ days'
WHERE @SCOPE@;

UPDATE reservation_receipts
SET value_date  = value_date  - interval '@DAYS@ days',
    recorded_at = recorded_at - interval '@DAYS@ days'
WHERE @SCOPE@;

-- Counted under the same scope, so the answer describes what was actually touched.
SELECT count(*) AS claims_rewound FROM claims WHERE @SCOPE@;
SELECT count(*) FILTER (WHERE matures_at <= now()) AS holds_now_matured FROM reservation_entries WHERE @SCOPE@;
SELECT count(*) FILTER (WHERE next_review_at <= now()) AS reviews_now_due FROM reservation_reviews WHERE @SCOPE@;
