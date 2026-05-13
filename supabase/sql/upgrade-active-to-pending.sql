-- Optional one-time upgrade for older versions of this scanner.
-- The new lifecycle is PENDING -> TRIGGERED -> WIN / LOSS / EXPIRED.
-- Older rows were stored as ACTIVE immediately, which could make outcome tracking inaccurate.

update trade_ideas
set status = 'PENDING',
    updated_at = now()
where scanner_code = 'xauusd-liquidity-sweep-background'
  and status = 'ACTIVE';
