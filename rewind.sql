-- Ages the local world by @DAYS@ days. Shared by `rewind.sh` (host, through `docker exec psql`) and
-- `POST /__admin/rewind` (the console, through lib/postgres.mjs) so the two can never drift: both read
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
--   - reservation_allowance_periods             -> the subject's the allowance month ages with everything else, so
--                                                      a rewind across a month boundary hands them a fresh
--                                                      allowance instead of a month already spent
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

-- The subject's the allowance month (Round 41). `period_month` is re-truncated rather than shifted by days,
-- because it is a month key and not a moment: rewinding 40 days has to land on the first of a month
-- or nothing will match it again. A rewind that crosses a boundary therefore leaves today's freeze
-- opening a *fresh* month, which is the honest ageing — a month spent in July is not spent in August.
UPDATE reservation_allowance_periods
SET period_month = date_trunc('month', period_month - interval '@DAYS@ days')::date,
    opened_at    = opened_at - interval '@DAYS@ days'
WHERE @SCOPE@;

-- Credits carry no customer of their own — they belong to a period — so the scope reaches them
-- through it. Ageing them with the period keeps the identity's arithmetic intact: a credit that
-- stayed put while its period moved would read as money arriving before the month it landed in.
UPDATE reservation_period_receipts
SET observed_at = observed_at - interval '@DAYS@ days'
WHERE period_id IN (SELECT id FROM reservation_allowance_periods WHERE @SCOPE@);

-- Counted under the same scope, so the answer describes what was actually touched. The holds line
-- counts what is protected rather than what has matured — with one clock there is no second state a
-- hold can be in, and whether the money may leave is the claim's gate, counted above it.
SELECT count(*) AS claims_rewound FROM claims WHERE @SCOPE@;
SELECT count(*) FILTER (WHERE status = 'ACTIVE') AS holds_protected FROM reservation_entries WHERE @SCOPE@;
SELECT count(*) FILTER (WHERE next_review_at <= now()) AS reviews_now_due FROM reservation_reviews WHERE @SCOPE@;
