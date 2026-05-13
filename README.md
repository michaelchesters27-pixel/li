# XAUUSD Liquidity Sweep Background Scanner

GitHub / Netlify / Supabase package using the same dashboard style as the reference scanner, rebuilt for the tightened XAUUSD liquidity sweep model.

## Locked core
- Asset: XAUUSD only
- Bias timeframe: H1
- Context timeframe: M15
- Trigger timeframe: M5
- Bias filter: H1 EMA50 direction + flat/chop filter
- M15 structure is now a soft check by default, not a hard blocker
- Active scan windows: 08:00-10:00 and 13:30-15:00 UK time
- Active scan cadence: every 5 minutes by default
- Monitor mode: ON by default, 17:00-22:00 UK time, every 60 minutes by default
- Monitor mode checks existing pending/triggered ideas only; it never creates new trade ideas
- Trade lifecycle: PENDING -> TRIGGERED -> WIN / LOSS / EXPIRED
- Set RR: live step control, default 1.5
- No daily/session trade idea cap; repeat ideas are controlled by cooldown
- Cooling-off after trade idea: adjustable 0 / 15 / 30 / 45 / 60 minutes, default 30
- Background scans: server-side on Netlify, not browser-based


## Fixes added in this version
- H1 EMA50 bias is less likely to stay stuck as neutral during normal gold movement.
- Liquidity levels are fixed before the sweep candles are checked, so the target level no longer moves with the latest candle.
- M15 structure no longer blocks the setup by default; it is shown as a soft check unless you switch it on/tighten it manually.
- The checklist has more steps, so progress should change scan by scan instead of looking frozen.
- The scanner now stores **WE_ARE_CLOSE** / **BUILDING** near-miss states during active windows, so you can see when criteria are building even without a full trade idea.
- Sweep detection now focuses on the correct side of liquidity: lows for bullish setups, highs for bearish setups.
- M5 confirmation is less unrealistic: it confirms a clean close back through the sweep body, not only a full close beyond the entire sweep candle extreme.

## Strategy tightening added in this version
- Trade ideas now start as **PENDING** stop orders, not active trades.
- A trade only becomes **TRIGGERED** if price touches the entry.
- A trade can only become **WIN** or **LOSS** after it has triggered.
- If entry never triggers within the Pending Expiry time, the idea becomes **EXPIRED**.
- If a triggered idea stays open too long, it can also expire by the Triggered Expiry setting.
- The M15 sweep check now includes the latest fully closed M15 candle.
- ATR-adaptive buffers are now supported by default, using a minimum entry/stop buffer plus M5 ATR fractions.
- If a candle hits both target and stop, the scanner records the conservative result as LOSS.

## Runtime settings now included
The dashboard Runtime Settings panel lets you change:
- Monitor Mode: ON / OFF
- Monitor Start
- Monitor End
- Monitor Every (minutes)
- Active Scan Every (minutes)
- Set RR
- London / New York windows
- Cooling-off after trade idea
- M15 Structure Filter ON / OFF
- M15 Structure EMA length
- Buffer Mode: ATR Adaptive or Fixed Only
- Min Entry Buffer
- Min Stop Buffer
- Entry ATR Fraction
- Stop ATR Fraction
- Pending Expiry Minutes
- Triggered Expiry Minutes
- Other strategy parameters

The Netlify monitor function wakes every 5 minutes, but it only runs a real monitor check when your saved **Monitor Every** timing is due. If monitor mode is OFF, outside monitor hours, or not due yet, it exits without using Twelve Data.

If there are no open ideas to monitor, monitor mode checks Supabase only and does not call Twelve Data.

## Netlify environment variables
Add these in Netlify:
- `APP_TIMEZONE`
- `TWELVEDATA_API_KEY`
- `SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY`

## Deploy steps
1. Push this whole folder to a new GitHub repo, or replace the existing repo files with this updated package.
2. Create/redeploy the Netlify site from that repo.
3. Make sure the four Netlify environment variables above are still present.
4. If this is a brand-new Supabase project, run `supabase/sql/schema.sql` in the Supabase SQL editor.
5. If this scanner already has old idea rows from the previous version, run `supabase/sql/upgrade-active-to-pending.sql` once in Supabase. This converts old `ACTIVE` rows into `PENDING` rows for the new lifecycle.
6. Open the dashboard.
7. Go to **Runtime Settings**, choose the cooling-off period you want, and press **Save Settings**. Default is 30 minutes.
8. Press **Run Scan Now** once to seed the first state row if needed.

## Notes
- `scan-active` is scheduled every 5 minutes on weekdays. The engine accepts slightly delayed Netlify wake-ups inside the active window, so a delayed 08:00 run at 08:01/08:02 still performs the scan instead of being skipped.
- `scan-monitor` is scheduled every 5 minutes on weekdays, but the scanner uses your Runtime Settings to decide whether a real monitor check is due.
- The frontend reads the latest state from Supabase and lets you change runtime settings.
- The scanner is allowed to return zero ideas on a day. It does not force a setup.
- The scanner no longer has a London/New York idea cap. It keeps scanning, but after a trade idea is created it blocks new ideas until the cooling-off period has cleared.
