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
--   - reservation_entries acquired_at                     -> draw-down order, so an aged world still consumes
--                                                      oldest-first the way the live one would
--   - reservation_reviews next_review_at       -> scheduled reviews come N days closer (and fall due)
-- Payment value dates are left alone: they only exist once a payout executed, and rewinding an
-- executed payment would rewrite history rather than age it.
--
-- **The hold side got much smaller with a tracked decision3 (Round 40)**, and that is the point of the change
-- rather than a side effect. Ageing the world used to have to move four more things — each hold's
-- `matures_at`, the pool's `watched_since`, and every observed deposit's `value_date`/`recorded_at` —
-- because frozen money carried a statutory month of its own and the *proof* of how old that money was
-- had its own clock behind it. the notification rule grants that month once, per claim, from service.
-- So the only clock a rewind now has to turn is the claim's, and "is this payable?" stopped
-- being a question about the pool at all.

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
SET acquired_at = acquired_at - interval '@DAYS@ days'
WHERE @SCOPE@;

UPDATE reservation_reviews
SET next_review_at = next_review_at - interval '@DAYS@ days',
    scheduled_at   = scheduled_at   - interval '@DAYS@ days'
WHERE @SCOPE@;

-- Counted under the same scope, so the answer describes what was actually touched. The holds line
-- counts what is protected rather than what has matured — with one clock there is no second state a
-- hold can be in, and whether the money may leave is the claim's gate, counted above it.
SELECT count(*) AS claims_rewound FROM claims WHERE @SCOPE@;
SELECT count(*) FILTER (WHERE status = 'ACTIVE') AS holds_protected FROM reservation_entries WHERE @SCOPE@;
SELECT count(*) FILTER (WHERE next_review_at <= now()) AS reviews_now_due FROM reservation_reviews WHERE @SCOPE@;
