const { DateTime } = require('luxon');
const { createSupabaseAdmin } = require('./supabase');
const { DEFAULT_SETTINGS, mergeSettings } = require('./default-settings');
const { ema, atr, round, clamp } = require('./math');

const SYMBOL = 'XAU/USD';
const PAIR = 'XAUUSD';
const SCANNER_CODE = 'xauusd-liquidity-sweep-background';
const APP_TZ = process.env.APP_TIMEZONE || 'Europe/London';

function jsonHeaders() {
  return {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  };
}

function parseTimeToMinutes(text) {
  const [h, m] = String(text || '00:00').split(':').map((v) => Number(v || 0));
  return h * 60 + m;
}

function nowLocal() {
  return DateTime.now().setZone(APP_TZ);
}

function weekdayAllowed(settings, local) {
  if (settings.weekendScanning) return true;
  return local.weekday >= 1 && local.weekday <= 5;
}

function insideWindow(local, startText, endText) {
  const minutes = local.hour * 60 + local.minute;
  const start = parseTimeToMinutes(startText);
  const end = parseTimeToMinutes(endText);
  return minutes >= start && minutes < end;
}

function sessionNameFromLocal(settings, local) {
  if (insideWindow(local, settings.londonSession.start, settings.londonSession.end)) return 'LONDON';
  if (insideWindow(local, settings.newYorkSession.start, settings.newYorkSession.end)) return 'NEW_YORK';
  return 'OFF';
}

function getScheduleState(settings, local) {
  const london = weekdayAllowed(settings, local) && insideWindow(local, settings.londonSession.start, settings.londonSession.end);
  const newYork = weekdayAllowed(settings, local) && insideWindow(local, settings.newYorkSession.start, settings.newYorkSession.end);
  const activeWindow = london || newYork;
  const monitorWindow = weekdayAllowed(settings, local) && settings.monitorEnabled && insideWindow(local, settings.monitorStart, settings.monitorEnd);
  return {
    london,
    newYork,
    activeWindow,
    monitorWindow,
    sessionName: london ? 'LONDON' : newYork ? 'NEW_YORK' : monitorWindow ? 'MONITOR' : 'OFF',
    mode: activeWindow ? 'ACTIVE' : monitorWindow ? 'MONITOR' : 'IDLE',
  };
}

function minutesOfDay(local) {
  return local.hour * 60 + local.minute;
}

function isAlignedFromWindowStart(local, startText, intervalMin) {
  const safe = Math.max(1, Number(intervalMin || 1));
  const diff = minutesOfDay(local) - parseTimeToMinutes(startText);
  return diff >= 0 && diff % safe === 0;
}

function isWithinDueSlot(local, startText, intervalMin) {
  const safe = Math.max(5, Number(intervalMin || 5));
  const diff = minutesOfDay(local) - parseTimeToMinutes(startText);
  if (diff < 0) return false;

  // Netlify scheduled functions can execute slightly after the exact cron minute.
  // The active function already wakes every 5 minutes, so accept the whole
  // current 5-minute wake-up slot instead of rejecting a scan at 08:01/08:02.
  if (safe <= 5) return true;

  return diff % safe < 5;
}

function isActiveDue(settings, local) {
  const schedule = getScheduleState(settings, local);
  return (
    (schedule.london && isWithinDueSlot(local, settings.londonSession.start, settings.activeScanIntervalMin)) ||
    (schedule.newYork && isWithinDueSlot(local, settings.newYorkSession.start, settings.activeScanIntervalMin))
  );
}

function isMonitorDue(settings, local) {
  const schedule = getScheduleState(settings, local);
  return schedule.monitorWindow && isWithinDueSlot(local, settings.monitorStart, settings.monitorScanIntervalMin);
}

function isPlannedActiveDue(settings, local) {
  const schedule = getScheduleState(settings, local);
  return (
    (schedule.london && isAlignedFromWindowStart(local, settings.londonSession.start, settings.activeScanIntervalMin)) ||
    (schedule.newYork && isAlignedFromWindowStart(local, settings.newYorkSession.start, settings.activeScanIntervalMin))
  );
}

function isPlannedMonitorDue(settings, local) {
  const schedule = getScheduleState(settings, local);
  return schedule.monitorWindow && isAlignedFromWindowStart(local, settings.monitorStart, settings.monitorScanIntervalMin);
}

function isDueTrigger(trigger, settings, local, force = false) {
  if (force) return true;
  if (trigger === 'MANUAL') return true;
  if (trigger === 'ACTIVE') return isActiveDue(settings, local);
  if (trigger === 'MONITOR') return isMonitorDue(settings, local);
  return isActiveDue(settings, local) || isMonitorDue(settings, local);
}

function computeNextScanText(settings, local) {
  for (let i = 1; i <= 7 * 24 * 60; i += 1) {
    const candidate = local.plus({ minutes: i }).startOf('minute');
    if (!weekdayAllowed(settings, candidate)) continue;
    if (isPlannedActiveDue(settings, candidate) || isPlannedMonitorDue(settings, candidate)) {
      return candidate.toFormat('HH:mm');
    }
  }
  return '--';
}

async function fetchSeries(interval, outputsize = 180) {
  const key = process.env.TWELVEDATA_API_KEY;
  if (!key) throw new Error('Missing TWELVEDATA_API_KEY');
  const url = new URL('https://api.twelvedata.com/time_series');
  url.searchParams.set('symbol', SYMBOL);
  url.searchParams.set('interval', interval);
  url.searchParams.set('outputsize', String(outputsize));
  url.searchParams.set('timezone', 'UTC');
  url.searchParams.set('apikey', key);

  const res = await fetch(url.toString());
  if (!res.ok) throw new Error(`Twelve Data HTTP ${res.status}`);
  const json = await res.json();
  if (json.status === 'error') throw new Error(json.message || 'Twelve Data error');

  const values = Array.isArray(json.values) ? json.values.slice().reverse() : [];
  return values.map((row) => ({
    datetime: row.datetime,
    open: Number(row.open),
    high: Number(row.high),
    low: Number(row.low),
    close: Number(row.close),
    volume: Number(row.volume || 0),
  }));
}

function toLocal(candle) {
  return DateTime.fromSQL(candle.datetime, { zone: 'utc' }).setZone(APP_TZ);
}

function lastClosed(candles, local) {
  const cutoff = local.startOf('minute').toMillis();
  return candles.filter((c) => toLocal(c).toMillis() < cutoff);
}

function buildDailyLevels(m15, local) {
  const byDate = new Map();
  for (const candle of m15) {
    const d = toLocal(candle).toISODate();
    if (!byDate.has(d)) byDate.set(d, []);
    byDate.get(d).push(candle);
  }
  const dates = Array.from(byDate.keys()).sort();
  const today = local.toISODate();
  const prevDate = dates.filter((d) => d < today).at(-1);

  const prevDay = prevDate ? byDate.get(prevDate) : [];
  const todayRows = byDate.get(today) || [];

  const prevDayHigh = prevDay.length ? Math.max(...prevDay.map((c) => c.high)) : null;
  const prevDayLow = prevDay.length ? Math.min(...prevDay.map((c) => c.low)) : null;

  const asiaRows = todayRows.filter((c) => {
    const t = toLocal(c);
    const minutes = t.hour * 60 + t.minute;
    return minutes >= 0 && minutes < parseTimeToMinutes('08:00');
  });

  const londonRows = todayRows.filter((c) => {
    const t = toLocal(c);
    const minutes = t.hour * 60 + t.minute;
    return minutes >= parseTimeToMinutes('08:00') && minutes < parseTimeToMinutes('13:30');
  });

  const newYorkRows = todayRows.filter((c) => {
    const t = toLocal(c);
    const minutes = t.hour * 60 + t.minute;
    return minutes >= parseTimeToMinutes('13:30');
  });

  return {
    prevDayHigh: prevDayHigh == null ? null : round(prevDayHigh),
    prevDayLow: prevDayLow == null ? null : round(prevDayLow),
    asiaHigh: asiaRows.length ? round(Math.max(...asiaRows.map((c) => c.high))) : null,
    asiaLow: asiaRows.length ? round(Math.min(...asiaRows.map((c) => c.low))) : null,
    londonHigh: londonRows.length ? round(Math.max(...londonRows.map((c) => c.high))) : null,
    londonLow: londonRows.length ? round(Math.min(...londonRows.map((c) => c.low))) : null,
    newYorkHigh: newYorkRows.length ? round(Math.max(...newYorkRows.map((c) => c.high))) : null,
    newYorkLow: newYorkRows.length ? round(Math.min(...newYorkRows.map((c) => c.low))) : null,
  };
}

function buildRoundLevels(price) {
  if (!Number.isFinite(price)) return [];
  const step = 10;
  const nearest = Math.round(price / step) * step;
  return [nearest - step, nearest, nearest + step].map((v, idx) => ({
    name: idx === 0 ? 'Round -10' : idx === 1 ? 'Nearest Round' : 'Round +10',
    price: round(v),
    type: 'ROUND',
  }));
}

function buildSwingLevels(m15, settings) {
  const lookback = Math.max(8, Number(settings.recentSwingLookback || 24));
  const rows = m15.slice(-lookback);
  if (!rows.length) return [];
  return [
    { name: 'Recent M15 Swing High', price: round(Math.max(...rows.map((c) => c.high))), type: 'SWING' },
    { name: 'Recent M15 Swing Low', price: round(Math.min(...rows.map((c) => c.low))), type: 'SWING' },
  ];
}

function buildMeaningfulLevels(m15, latestPrice, settings, local) {
  const daily = buildDailyLevels(m15, local);
  const base = [
    { name: 'Previous Day High', price: daily.prevDayHigh, type: 'PDH' },
    { name: 'Previous Day Low', price: daily.prevDayLow, type: 'PDL' },
    { name: 'Asia High', price: daily.asiaHigh, type: 'ASIA' },
    { name: 'Asia Low', price: daily.asiaLow, type: 'ASIA' },
    { name: 'London High', price: daily.londonHigh, type: 'SESSION' },
    { name: 'London Low', price: daily.londonLow, type: 'SESSION' },
    { name: 'New York High', price: daily.newYorkHigh, type: 'SESSION' },
    { name: 'New York Low', price: daily.newYorkLow, type: 'SESSION' },
    ...buildSwingLevels(m15, settings),
    ...buildRoundLevels(latestPrice),
  ];

  const deduped = [];
  const seen = new Set();
  for (const level of base) {
    if (level.price == null) continue;
    const key = `${level.type}:${round(level.price, 1)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(level);
  }
  return { levels: deduped, daily };
}


function buildBias(h1, settings) {
  const closes = h1.map((c) => c.close);
  const ema50Arr = ema(closes, settings.h1EmaLength || 50);
  const atrArr = atr(h1, 14);
  const latest = h1.at(-1);
  const prev = h1.at(-2);
  const ema50 = ema50Arr.at(-1);
  const prevEma50 = ema50Arr.at(-2);
  const h1Atr = atrArr.at(-1);

  if (!latest || !prev || ema50 == null || prevEma50 == null || h1Atr == null) {
    return { bias: 'NEUTRAL', flat: true, ema50: round(ema50), slope: null, atr: round(h1Atr), reason: 'Not enough H1 data' };
  }

  const slope = ema50 - prevEma50;
  const distance = latest.close - ema50;
  const absDistance = Math.abs(distance);
  const flatThreshold = h1Atr * Number(settings.h1FlatAtrFraction || 0.04);
  const compressionThreshold = h1Atr * 0.04;
  const flat = Math.abs(slope) < flatThreshold && absDistance < compressionThreshold;

  let bias = 'NEUTRAL';
  if (!flat && latest.close > ema50) bias = 'BULLISH';
  if (!flat && latest.close < ema50) bias = 'BEARISH';

  const slopeText = slope > 0 ? 'rising' : slope < 0 ? 'falling' : 'flat';
  return {
    bias,
    flat,
    ema50: round(ema50),
    slope: round(slope, 3),
    atr: round(h1Atr),
    priceVsEma: round(distance),
    reason: flat
      ? 'H1 price is compressed around EMA50, so bias is neutral'
      : `${bias} by H1 close versus EMA50; EMA50 is ${slopeText}`,
  };
}

function buildM15Structure(m15, settings, bias) {
  if (!settings.m15StructureEnabled) {
    return { passed: true, direction: 'DISABLED', reason: 'M15 structure check is disabled' };
  }

  const length = Math.max(5, Number(settings.m15StructureEmaLength || 20));
  const closes = m15.map((c) => c.close);
  const emaArr = ema(closes, length);
  const latest = m15.at(-1);
  const prev = m15.at(-2);
  const structureEma = emaArr.at(-1);
  const prevStructureEma = emaArr.at(-2);

  if (!latest || !prev || structureEma == null || prevStructureEma == null || bias === 'NEUTRAL') {
    return { passed: false, direction: 'NEUTRAL', ema: round(structureEma), reason: 'Not enough M15 structure data' };
  }

  const slope = structureEma - prevStructureEma;
  const bullish = latest.close > structureEma && slope >= 0;
  const bearish = latest.close < structureEma && slope <= 0;
  const passed = (bias === 'BULLISH' && bullish) || (bias === 'BEARISH' && bearish);
  const direction = bullish ? 'BULLISH' : bearish ? 'BEARISH' : 'NEUTRAL';

  return {
    passed,
    direction,
    ema: round(structureEma),
    slope: round(slope, 3),
    reason: passed
      ? `M15 structure agrees with ${bias} H1 bias`
      : `M15 structure does not agree with ${bias} H1 bias yet`,
  };
}

function resolveTradeBuffers(settings, m5) {
  const m5Atr = atr(m5, 14).at(-1);
  const minEntryBuffer = Math.max(0, Number(settings.m5EntryBuffer || 0));
  const minStopBuffer = Math.max(0, Number(settings.stopBuffer || 0));

  if (settings.useAtrBuffers && Number.isFinite(m5Atr)) {
    const entryByAtr = m5Atr * Number(settings.entryAtrFraction || 0.08);
    const stopByAtr = m5Atr * Number(settings.stopAtrFraction || 0.15);
    return {
      mode: 'ATR',
      m5Atr: round(m5Atr),
      entryBuffer: round(Math.max(minEntryBuffer, entryByAtr), 3),
      stopBuffer: round(Math.max(minStopBuffer, stopByAtr), 3),
      minEntryBuffer: round(minEntryBuffer, 3),
      minStopBuffer: round(minStopBuffer, 3),
      entryAtrFraction: Number(settings.entryAtrFraction || 0.08),
      stopAtrFraction: Number(settings.stopAtrFraction || 0.15),
    };
  }

  return {
    mode: 'FIXED',
    m5Atr: Number.isFinite(m5Atr) ? round(m5Atr) : null,
    entryBuffer: round(minEntryBuffer, 3),
    stopBuffer: round(minStopBuffer, 3),
    minEntryBuffer: round(minEntryBuffer, 3),
    minStopBuffer: round(minStopBuffer, 3),
    entryAtrFraction: Number(settings.entryAtrFraction || 0.08),
    stopAtrFraction: Number(settings.stopAtrFraction || 0.15),
  };
}

function candleBodyPct(candle) {
  const range = candle.high - candle.low;
  if (!range) return 0;
  return Math.abs(candle.close - candle.open) / range;
}

function rejectStrength(candle, direction) {
  const range = candle.high - candle.low;
  if (!range) return 0;
  if (direction === 'BUY') {
    const lowerWick = Math.min(candle.open, candle.close) - candle.low;
    return lowerWick / range;
  }
  const upperWick = candle.high - Math.max(candle.open, candle.close);
  return upperWick / range;
}


function levelMatchesSweepSide(level, direction, candle, atrValue) {
  const name = String(level.name || '').toLowerCase();
  const lowLevel = name.includes('low') || level.type === 'PDL';
  const highLevel = name.includes('high') || level.type === 'PDH';
  if (direction === 'BUY') {
    return lowLevel || (level.type === 'ROUND' && Number(level.price) <= candle.close + atrValue * 0.25);
  }
  return highLevel || (level.type === 'ROUND' && Number(level.price) >= candle.close - atrValue * 0.25);
}

function findSweepSetup(m15, levels, biasObj, settings) {
  const bias = biasObj.bias;
  const m15Atr = atr(m15, 14).at(-1);
  const lookback = Math.max(2, Number(settings.sweepLookbackCandles || 6));
  const latestRows = m15.slice(-lookback);

  if (!latestRows.length || m15Atr == null || bias === 'NEUTRAL') {
    return { found: false, near: false, reason: bias === 'NEUTRAL' ? 'H1 bias is not tradable' : 'Not enough M15 data', atr: round(m15Atr) };
  }

  const minSweepDistance = m15Atr * Number(settings.minSweepDistanceAtrFraction || 0.04);
  const nearSweepDistance = m15Atr * Number(settings.nearSweepAtrFraction || 0.35);
  const candidates = [];
  let nearest = null;

  function trackNearest(direction, level, distance) {
    if (!Number.isFinite(distance)) return;
    if (!nearest || distance < nearest.distance) {
      nearest = {
        direction,
        levelName: level.name,
        levelType: level.type,
        levelPrice: round(level.price),
        distance: round(distance, 3),
        distanceAtr: Number((distance / m15Atr).toFixed(2)),
      };
    }
  }

  for (const candle of latestRows) {
    for (const level of levels) {
      if (!Number.isFinite(Number(level.price))) continue;

      if (bias === 'BULLISH' && levelMatchesSweepSide(level, 'BUY', candle, m15Atr)) {
        const distanceToLow = Math.abs(candle.low - level.price);
        trackNearest('BUY', level, distanceToLow);
        const swept = candle.low <= level.price - minSweepDistance;
        const reclaimed = candle.close > level.price;
        const rejection = rejectStrength(candle, 'BUY');
        if (swept && reclaimed) {
          const score = ((level.price - candle.low) / m15Atr) + rejection + candleBodyPct(candle);
          candidates.push({
            direction: 'BUY',
            levelName: level.name,
            levelType: level.type,
            levelPrice: round(level.price),
            sweepCandle: candle,
            sweepExtreme: candle.low,
            reclaimClose: candle.close,
            rejectionStrength: Number(rejection.toFixed(2)),
            bodyPct: Number(candleBodyPct(candle).toFixed(2)),
            score,
          });
        }
      }

      if (bias === 'BEARISH' && levelMatchesSweepSide(level, 'SELL', candle, m15Atr)) {
        const distanceToHigh = Math.abs(candle.high - level.price);
        trackNearest('SELL', level, distanceToHigh);
        const swept = candle.high >= level.price + minSweepDistance;
        const reclaimed = candle.close < level.price;
        const rejection = rejectStrength(candle, 'SELL');
        if (swept && reclaimed) {
          const score = ((candle.high - level.price) / m15Atr) + rejection + candleBodyPct(candle);
          candidates.push({
            direction: 'SELL',
            levelName: level.name,
            levelType: level.type,
            levelPrice: round(level.price),
            sweepCandle: candle,
            sweepExtreme: candle.high,
            reclaimClose: candle.close,
            rejectionStrength: Number(rejection.toFixed(2)),
            bodyPct: Number(candleBodyPct(candle).toFixed(2)),
            score,
          });
        }
      }
    }
  }

  if (!candidates.length) {
    const near = nearest && nearest.distance <= nearSweepDistance;
    return {
      found: false,
      near: !!near,
      nearest,
      reason: near
        ? `Price is close to ${nearest.levelName} but no sweep-and-reclaim candle has closed yet`
        : 'No valid M15 liquidity sweep with reclaim found',
      atr: round(m15Atr),
    };
  }

  candidates.sort((a, b) => b.score - a.score);
  return {
    found: true,
    near: true,
    atr: round(m15Atr),
    ...candidates[0],
  };
}


function findM5Confirmation(m5, sweepSetup, settings, local) {
  if (!sweepSetup?.found) return { confirmed: false, reason: 'No sweep selected' };
  const sweepTime = toLocal(sweepSetup.sweepCandle);
  const sweepMillis = sweepTime.toMillis();
  const cutoff = local.startOf('minute').toMillis();
  const rows = m5.filter((c) => {
    const millis = toLocal(c).toMillis();
    return millis > sweepMillis && millis < cutoff;
  });
  const recent = rows.slice(-Math.max(2, settings.m5ConfirmationLookback || 6));
  if (!recent.length) return { confirmed: false, reason: 'Waiting for M5 confirmation after the M15 sweep candle' };

  if (sweepSetup.direction === 'BUY') {
    const bodyReclaim = Math.max(sweepSetup.levelPrice, Math.max(sweepSetup.sweepCandle.open, sweepSetup.sweepCandle.close));
    const confirmation = recent.find((c) => c.close > bodyReclaim && c.close > c.open);
    if (!confirmation) return { confirmed: false, reason: 'Sweep is in place but M5 has not closed bullish back through the sweep body yet' };
    return { confirmed: true, candle: confirmation, reason: 'M5 bullish close confirmed after the sweep reclaim' };
  }

  const bodyReclaim = Math.min(sweepSetup.levelPrice, Math.min(sweepSetup.sweepCandle.open, sweepSetup.sweepCandle.close));
  const confirmation = recent.find((c) => c.close < bodyReclaim && c.close < c.open);
  if (!confirmation) return { confirmed: false, reason: 'Sweep is in place but M5 has not closed bearish back through the sweep body yet' };
  return { confirmed: true, candle: confirmation, reason: 'M5 bearish close confirmed after the sweep reclaim' };
}

function buildTrade(sweepSetup, confirmation, settings, m5) {
  if (!sweepSetup?.found || !confirmation?.confirmed) return null;

  const buffers = resolveTradeBuffers(settings, m5);
  const entryBuffer = Number(buffers.entryBuffer || 0);
  const stopBuffer = Number(buffers.stopBuffer || 0);

  if (sweepSetup.direction === 'BUY') {
    const entry = round(confirmation.candle.high + entryBuffer);
    const stop = round(sweepSetup.sweepExtreme - stopBuffer);
    const risk = entry - stop;
    if (risk <= 0) return null;
    return {
      direction: 'BUY',
      entry,
      stop,
      target: round(entry + risk * Number(settings.setRR || 1.5)),
      rr: Number(Number(settings.setRR || 1.5).toFixed(1)),
      actionable: true,
      lifecycle: 'PENDING_STOP_ORDER',
      risk: round(risk),
      buffers,
    };
  }

  const entry = round(confirmation.candle.low - entryBuffer);
  const stop = round(sweepSetup.sweepExtreme + stopBuffer);
  const risk = stop - entry;
  if (risk <= 0) return null;
  return {
    direction: 'SELL',
    entry,
    stop,
    target: round(entry - risk * Number(settings.setRR || 1.5)),
    rr: Number(Number(settings.setRR || 1.5).toFixed(1)),
    actionable: true,
    lifecycle: 'PENDING_STOP_ORDER',
    risk: round(risk),
    buffers,
  };
}


function buildChecklist(schedule, biasObj, m15Structure, sweepSetup, confirmation, trade, cooldownReady, levelsReady = true) {
  return [
    { key: 'window', label: 'Inside active London / New York window', passed: schedule.activeWindow },
    { key: 'bias', label: 'H1 directional bias is tradable', passed: biasObj.bias !== 'NEUTRAL' && !biasObj.flat },
    { key: 'levels', label: 'Fixed liquidity levels are mapped', passed: !!levelsReady },
    { key: 'near_sweep', label: 'Price is close to or sweeping a meaningful level', passed: !!(sweepSetup?.near || sweepSetup?.found) },
    { key: 'sweep', label: 'M15 sweep reclaimed the level', passed: !!sweepSetup?.found },
    { key: 'm15_structure', label: 'M15 structure check passes if enabled', passed: !!m15Structure?.passed },
    { key: 'm5', label: 'M5 confirmation is present', passed: !!confirmation?.confirmed },
    { key: 'trade', label: 'Pending stop-order structure is valid', passed: !!trade },
    { key: 'cooldown', label: 'Cooling-off period has cleared', passed: cooldownReady },
  ];
}

function computeProgress(checklist) {
  if (!Array.isArray(checklist) || !checklist.length) return 0;
  const passed = checklist.filter((item) => item.passed).length;
  return clamp(Math.round((passed / checklist.length) * 100), 0, 100);
}


function buildSummaryAndState(schedule, biasObj, m15Structure, sweepSetup, confirmation, trade, cooldownReady, checklist, cooldownState = null) {
  const passed = Array.isArray(checklist) ? checklist.filter((item) => item.passed).length : 0;

  if (!schedule.activeWindow) {
    return {
      state: 'NO_TRADE',
      summary: 'Outside the active London / New York trade-idea windows.',
    };
  }

  if (biasObj.bias === 'NEUTRAL' || biasObj.flat) {
    return {
      state: 'NO_TRADE',
      summary: biasObj.reason || 'H1 EMA50 bias is neutral.',
    };
  }

  if (m15Structure?.hardBlocked) {
    return {
      state: 'NO_TRADE',
      summary: m15Structure.reason || 'M15 structure filter blocked this scan.',
    };
  }

  if (!sweepSetup?.found) {
    return {
      state: sweepSetup?.near || passed >= 4 ? 'WE_ARE_CLOSE' : 'NO_TRADE',
      summary: sweepSetup?.reason || 'No valid M15 sweep-and-reclaim yet.',
    };
  }

  if (!confirmation?.confirmed) {
    return {
      state: 'WE_ARE_CLOSE',
      summary: confirmation?.reason || 'M15 sweep is there; waiting for M5 confirmation.',
    };
  }

  if (!trade) {
    return {
      state: 'TRADE_PASSED',
      summary: 'Confirmation exists, but the pending stop-order structure is no longer clean enough.',
    };
  }

  if (!cooldownReady) {
    return {
      state: 'TRADE_PASSED',
      summary: `A valid setup exists, but cooling-off is active for ${cooldownState?.remainingMinutes ?? 0} more minute(s).`,
    };
  }

  return {
    state: trade.direction === 'BUY' ? 'BUY_IDEA' : 'SELL_IDEA',
    summary: `${trade.direction} pending stop order after ${sweepSetup.levelName} sweep and reclaim.`,
  };
}

async function getCooldownState(supabase, settings, local) {
  const cooldownMinutes = Math.max(0, Number(settings.tradeCooldownMinutes || 0));

  if (!cooldownMinutes) {
    return {
      enabled: false,
      active: false,
      cooldownMinutes: 0,
      remainingMinutes: 0,
      lastIdeaAt: null,
      text: 'Off',
    };
  }

  const since = local.minus({ minutes: cooldownMinutes }).toUTC().toISO();
  const { data, error } = await supabase
    .from('trade_ideas')
    .select('scan_time,state,direction,session,status')
    .eq('scanner_code', SCANNER_CODE)
    .in('state', ['BUY_IDEA', 'SELL_IDEA'])
    .gte('scan_time', since)
    .order('scan_time', { ascending: false })
    .limit(1);

  if (error) throw error;

  const latest = Array.isArray(data) && data.length ? data[0] : null;
  if (!latest?.scan_time) {
    return {
      enabled: true,
      active: false,
      cooldownMinutes,
      remainingMinutes: 0,
      lastIdeaAt: null,
      text: `Ready (${cooldownMinutes} min cooldown)`,
    };
  }

  const lastIdeaLocal = DateTime.fromISO(latest.scan_time, { zone: 'utc' }).setZone(APP_TZ);
  const elapsedMinutes = Math.max(0, Math.floor(local.diff(lastIdeaLocal, 'minutes').minutes));
  const remainingMinutes = Math.max(0, cooldownMinutes - elapsedMinutes);
  const active = remainingMinutes > 0;

  return {
    enabled: true,
    active,
    cooldownMinutes,
    remainingMinutes,
    lastIdeaAt: latest.scan_time,
    lastDirection: latest.direction || null,
    lastSession: latest.session || null,
    lastStatus: latest.status || null,
    text: active
      ? `Active — ${remainingMinutes} min remaining after last ${latest.direction || 'trade'} idea`
      : `Ready (${cooldownMinutes} min cooldown)`,
  };
}

function fingerprintFor(local, session, sweepSetup, trade) {
  const sweepTime = toLocal(sweepSetup.sweepCandle).toFormat('yyyyLLdd-HHmm');
  return [
    SCANNER_CODE,
    local.toFormat('yyyyLLdd'),
    session,
    sweepSetup.direction,
    sweepSetup.levelType,
    round(sweepSetup.levelPrice, 1),
    sweepTime,
    round(trade.entry, 2),
  ].join('|');
}

function isRealTradeIdea(row) {
  return row && (row.state === 'BUY_IDEA' || row.state === 'SELL_IDEA');
}

function isTriggeredTradeRow(row) {
  return isRealTradeIdea(row) && ['TRIGGERED', 'WIN', 'LOSS'].includes(row.status);
}

function isOpenTradeIdea(row) {
  return isRealTradeIdea(row) && ['PENDING', 'TRIGGERED'].includes(row.status);
}

function lifecycleLabelForTrade(trade) {
  if (!trade) return null;
  const direction = trade.direction || null;
  const status = trade.status || null;
  if (status === 'PENDING') return direction === 'BUY' ? 'BUY STOP ORDER' : direction === 'SELL' ? 'SELL STOP ORDER' : 'PENDING STOP ORDER';
  if (status === 'TRIGGERED') return direction === 'BUY' ? 'LIVE BUY' : direction === 'SELL' ? 'LIVE SELL' : 'TRIGGERED';
  return status || null;
}

function statsFromIdeas(rows) {
  const realIdeas = (rows || []).filter(isRealTradeIdea);
  const triggeredTradeRows = realIdeas.filter(isTriggeredTradeRow);
  const totalIdeas = triggeredTradeRows.length;
  const wins = realIdeas.filter((r) => r.status === 'WIN').length;
  const losses = realIdeas.filter((r) => r.status === 'LOSS').length;
  const pending = realIdeas.filter((r) => r.status === 'PENDING').length;
  const triggered = realIdeas.filter((r) => r.status === 'TRIGGERED').length;
  const active = pending + triggered;
  const expired = realIdeas.filter((r) => r.status === 'EXPIRED').length;
  const close = 0;
  const passed = 0;
  const finished = wins + losses;
  const winRate = finished ? Math.round((wins / finished) * 100) : 0;
  return { totalIdeas, wins, losses, pending, triggered, active, expired, close, passed, winRate };
}

async function loadIdeasAndStats(supabase) {
  const { data: rows, error } = await supabase
    .from('trade_ideas')
    .select('*')
    .eq('scanner_code', SCANNER_CODE)
    .in('state', ['BUY_IDEA', 'SELL_IDEA'])
    .order('scan_time', { ascending: false })
    .limit(50);

  if (error) throw error;

  const allRows = rows || [];
  const activeIdea = allRows.find(isOpenTradeIdea) || null;
  const triggeredTradesOnly = allRows.filter(isTriggeredTradeRow).slice(0, 25);

  return {
    activeIdea: activeIdea ? {
      time: activeIdea.scan_time,
      state: activeIdea.state,
      direction: activeIdea.direction,
      session: activeIdea.session,
      entry: activeIdea.entry,
      stop: activeIdea.stop,
      target: activeIdea.target,
      rr: activeIdea.rr,
      status: activeIdea.status,
      lifecycle: lifecycleLabelForTrade(activeIdea),
    } : null,
    ideas: triggeredTradesOnly.map((row) => ({
      time: row.scan_time,
      state: row.state,
      direction: row.direction,
      session: row.session,
      entry: row.entry,
      stop: row.stop,
      target: row.target,
      rr: row.rr,
      status: row.status,
    })),
    stats: statsFromIdeas(allRows),
  };
}

function buildDashboardPayload(stateRow, settingsProfile, nextScanText, ideas, stats, activeIdea = null) {
  const payload = stateRow?.raw_payload || {};
  const checklist = Array.isArray(stateRow?.checklist) ? stateRow.checklist : payload.checklist || [];
  const keyLevels = stateRow?.key_levels || payload.keyLevels || {};
  const latestState = stateRow?.state || 'NO_TRADE';
  const latestStateIsTradeIdea = latestState === 'BUY_IDEA' || latestState === 'SELL_IDEA';
  const latestTrade = latestStateIsTradeIdea ? {
    direction: stateRow?.direction || payload.trade?.direction || null,
    entry: stateRow?.entry ?? payload.trade?.entry ?? null,
    stop: stateRow?.stop ?? payload.trade?.stop ?? null,
    target: stateRow?.target ?? payload.trade?.target ?? null,
    rr: stateRow?.rr ?? payload.trade?.rr ?? payload.setRR ?? null,
    status: 'PENDING',
    lifecycle: payload.trade?.lifecycleLabel || payload.trade?.lifecycle || null,
  } : null;
  const displayTrade = activeIdea || latestTrade;

  return {
    ok: true,
    scanner: {
      pair: PAIR,
      state: latestState,
      summary: stateRow?.summary || 'No scan state yet.',
      progressPercent: stateRow?.progress_percent || 0,
      lastScanAt: stateRow?.last_scan_time || null,
      nextScanText: nextScanText || '--',
      settingsProfile,
      price: payload.currentPrice ?? keyLevels.currentPrice ?? null,
      bias: stateRow?.bias || payload.bias || '--',
      session: stateRow?.session || payload.session || '--',
      pullbackContext: payload.pullbackContext || '--',
      confirmationContext: payload.confirmationContext || '--',
      checklist,
      trade: displayTrade ? {
        direction: displayTrade.direction || null,
        entry: displayTrade.entry ?? null,
        stop: displayTrade.stop ?? null,
        target: displayTrade.target ?? null,
        rr: displayTrade.rr ?? payload.setRR ?? null,
        status: displayTrade.status || null,
        actionable: displayTrade.status === 'PENDING' || latestStateIsTradeIdea,
        lifecycle: displayTrade.lifecycle || lifecycleLabelForTrade(displayTrade),
      } : {
        direction: null,
        entry: null,
        stop: null,
        target: null,
        rr: payload.setRR ?? null,
        status: null,
        actionable: false,
        lifecycle: null,
      },
      configuredRR: payload.setRR ?? null,
      cooldown: payload.cooldown || null,
      cooldownText: payload.cooldown?.text || '--',
      levels: {
        currentPrice: keyLevels.currentPrice ?? null,
        h1Ema50: keyLevels.h1Ema50 ?? null,
        h1Atr: keyLevels.h1Atr ?? null,
        m15Atr: keyLevels.m15Atr ?? null,
        sweepLevel: keyLevels.sweepLevel ?? null,
        sweepExtreme: keyLevels.sweepExtreme ?? null,
        previousDayHigh: keyLevels.previousDayHigh ?? null,
        previousDayLow: keyLevels.previousDayLow ?? null,
        asiaHigh: keyLevels.asiaHigh ?? null,
        asiaLow: keyLevels.asiaLow ?? null,
        recentSwingHigh: keyLevels.recentSwingHigh ?? null,
        recentSwingLow: keyLevels.recentSwingLow ?? null,
        roundNumber: keyLevels.roundNumber ?? null,
        trigger: displayTrade?.entry ?? null,
      },
      reasoning: stateRow?.reasoning || payload.reasoning || '--',
      ideas,
      stats,
    },
  };
}

async function loadRuntimeSettings() {
  const supabase = createSupabaseAdmin();
  const { data, error } = await supabase
    .from('scanner_settings')
    .select('*')
    .eq('id', 1)
    .maybeSingle();

  if (error) throw error;
  const merged = mergeSettings(data?.settings || {});
  return {
    ok: true,
    settings: merged,
    isDefaultProfile: !data || !!data.is_default_profile,
  };
}

async function saveRuntimeSettings(payload) {
  const supabase = createSupabaseAdmin();
  const settings = mergeSettings(payload || {});
  const { error } = await supabase.from('scanner_settings').upsert({
    id: 1,
    scanner_code: SCANNER_CODE,
    settings,
    is_default_profile: false,
    updated_at: new Date().toISOString(),
  });

  if (error) throw error;
  return { ok: true, settings, isDefaultProfile: false };
}

async function resetRuntimeSettings() {
  const supabase = createSupabaseAdmin();
  const settings = mergeSettings(DEFAULT_SETTINGS);
  const { error } = await supabase.from('scanner_settings').upsert({
    id: 1,
    scanner_code: SCANNER_CODE,
    settings,
    is_default_profile: true,
    updated_at: new Date().toISOString(),
  });

  if (error) throw error;
  return { ok: true, settings, isDefaultProfile: true };
}

async function loadDashboardState() {
  const supabase = createSupabaseAdmin();
  const [{ data: stateRow, error: stateError }, settingsResult] = await Promise.all([
    supabase.from('scanner_state').select('*').eq('id', 1).maybeSingle(),
    loadRuntimeSettings(),
  ]);
  if (stateError) throw stateError;
  const local = nowLocal();
  const { ideas, stats, activeIdea } = await loadIdeasAndStats(supabase);
  return buildDashboardPayload(stateRow, settingsResult.isDefaultProfile ? 'DEFAULT' : 'CUSTOM', computeNextScanText(settingsResult.settings, local), ideas, stats, activeIdea);
}

async function upsertTradeIdea(supabase, local, session, state, biasObj, trade, summary, checklist, sweepSetup, payload) {
  const fingerprint = fingerprintFor(local, session, sweepSetup, trade);
  const { data: existing, error: existingError } = await supabase
    .from('trade_ideas')
    .select('id')
    .eq('fingerprint', fingerprint)
    .maybeSingle();

  if (existingError) throw existingError;
  if (existing?.id) return false;

  const insertPayload = {
    scanner_code: SCANNER_CODE,
    pair: PAIR,
    state,
    direction: trade.direction,
    bias: biasObj.bias,
    session,
    entry: trade.entry,
    stop: trade.stop,
    target: trade.target,
    rr: trade.rr,
    progress_percent: payload.progressPercent,
    summary,
    checklist,
    status: 'PENDING',
    fingerprint,
    scan_time: local.toUTC().toISO(),
  };

  const { error } = await supabase.from('trade_ideas').insert(insertPayload);
  if (error) throw error;
  return true;
}


async function getOpenIdeas(supabase) {
  const { data: openIdeas, error } = await supabase
    .from('trade_ideas')
    .select('*')
    .eq('scanner_code', SCANNER_CODE)
    .in('status', ['PENDING', 'TRIGGERED'])
    .order('scan_time', { ascending: true });

  if (error) throw error;
  return openIdeas || [];
}

function ideaEntryTouched(idea, candle) {
  if (idea.direction === 'BUY') return candle.high >= Number(idea.entry);
  if (idea.direction === 'SELL') return candle.low <= Number(idea.entry);
  return false;
}

function ideaOutcomeTouched(idea, candle) {
  if (idea.direction === 'BUY') {
    const hitStop = candle.low <= Number(idea.stop);
    const hitTarget = candle.high >= Number(idea.target);
    if (hitStop && hitTarget) return { status: 'LOSS', price: Number(idea.stop), ambiguous: true };
    if (hitStop) return { status: 'LOSS', price: Number(idea.stop), ambiguous: false };
    if (hitTarget) return { status: 'WIN', price: Number(idea.target), ambiguous: false };
  }

  if (idea.direction === 'SELL') {
    const hitStop = candle.high >= Number(idea.stop);
    const hitTarget = candle.low <= Number(idea.target);
    if (hitStop && hitTarget) return { status: 'LOSS', price: Number(idea.stop), ambiguous: true };
    if (hitStop) return { status: 'LOSS', price: Number(idea.stop), ambiguous: false };
    if (hitTarget) return { status: 'WIN', price: Number(idea.target), ambiguous: false };
  }

  return null;
}

async function updateIdeaOutcomesIfNeeded(supabase, m5, local, settings, providedOpenIdeas = null) {
  const openIdeas = providedOpenIdeas || await getOpenIdeas(supabase);
  if (!openIdeas.length) return { checked: 0, updated: 0, pending: 0, triggered: 0, wins: 0, losses: 0, expired: 0 };

  let updated = 0;
  let pending = 0;
  let triggered = 0;
  let wins = 0;
  let losses = 0;
  let expired = 0;

  const cutoff = local.startOf('minute').toMillis();
  const closedM5 = m5.filter((c) => toLocal(c).toMillis() < cutoff);

  for (const idea of openIdeas) {
    const scanTime = DateTime.fromISO(idea.scan_time, { zone: 'utc' }).setZone(APP_TZ);
    const scanMillis = scanTime.toMillis();
    const rowsSinceIdea = closedM5.filter((c) => DateTime.fromSQL(c.datetime, { zone: 'utc' }).toMillis() >= scanMillis);
    const ageMinutes = Math.max(0, Math.floor(local.diff(scanTime, 'minutes').minutes));
    const triggeredUpdatedTime = DateTime.fromISO(idea.updated_at || idea.scan_time, { zone: 'utc' }).setZone(APP_TZ);
    const triggeredAgeMinutes = Math.max(0, Math.floor(local.diff(triggeredUpdatedTime, 'minutes').minutes));

    let nextStatus = null;
    let outcomePrice = null;
    let triggeredThisRun = idea.status === 'TRIGGERED';
    let triggerIndex = -1;

    if (idea.status === 'PENDING') {
      pending += 1;
      triggerIndex = rowsSinceIdea.findIndex((c) => ideaEntryTouched(idea, c));

      if (triggerIndex === -1) {
        if (ageMinutes >= Number(settings.pendingExpiryMinutes || 180)) {
          nextStatus = 'EXPIRED';
        }
      } else {
        triggeredThisRun = true;
        nextStatus = 'TRIGGERED';
        outcomePrice = Number(idea.entry);
      }
    } else if (idea.status === 'TRIGGERED') {
      triggered += 1;
      const updatedMillis = triggeredUpdatedTime.toMillis();
      triggerIndex = rowsSinceIdea.findIndex((c) => DateTime.fromSQL(c.datetime, { zone: 'utc' }).toMillis() > updatedMillis);
      if (triggerIndex < 0) triggerIndex = rowsSinceIdea.length;
    }

    if (triggeredThisRun) {
      const outcomeRows = idea.status === 'PENDING'
        ? rowsSinceIdea.slice(triggerIndex + 1)
        : rowsSinceIdea.slice(Math.max(0, triggerIndex));

      for (const candle of outcomeRows) {
        const outcome = ideaOutcomeTouched(idea, candle);
        if (outcome) {
          nextStatus = outcome.status;
          outcomePrice = outcome.price;
          break;
        }
      }

      if (idea.status === 'TRIGGERED' && (nextStatus === null || nextStatus === 'TRIGGERED') && triggeredAgeMinutes >= Number(settings.triggeredExpiryMinutes || 360)) {
        nextStatus = 'EXPIRED';
        outcomePrice = null;
      }
    }

    if (nextStatus) {
      const { error: updateError } = await supabase
        .from('trade_ideas')
        .update({
          status: nextStatus,
          outcome_price: outcomePrice,
          updated_at: new Date().toISOString(),
        })
        .eq('id', idea.id);

      if (updateError) throw updateError;
      updated += 1;
      if (nextStatus === 'TRIGGERED') triggered += 1;
      if (nextStatus === 'WIN') wins += 1;
      if (nextStatus === 'LOSS') losses += 1;
      if (nextStatus === 'EXPIRED') expired += 1;
    }
  }

  return { checked: openIdeas.length, updated, pending, triggered, wins, losses, expired };
}

async function runMonitorOnlyScan(supabase, settingsResult, local, trigger) {
  const settings = settingsResult.settings;
  const openIdeas = await getOpenIdeas(supabase);
  let currentPrice = null;
  let outcomeStats = { checked: openIdeas.length, updated: 0 };
  let usedMarketData = false;

  if (openIdeas.length) {
    const m5Series = await fetchSeries(settings.triggerTimeframe, 220);
    const m5 = lastClosed(m5Series, local);
    if (!m5.length) throw new Error('Provider returned insufficient M5 monitor candle data');
    currentPrice = round(m5.at(-1)?.close);
    outcomeStats = await updateIdeaOutcomesIfNeeded(supabase, m5, local, settings, openIdeas);
    usedMarketData = true;
  }

  const checklist = [
    { key: 'monitor_enabled', label: 'Monitor mode is ON', passed: !!settings.monitorEnabled },
    { key: 'monitor_window', label: 'Inside monitor window', passed: true },
    { key: 'open_ideas', label: openIdeas.length ? 'Pending/triggered ideas found to monitor' : 'No open ideas waiting', passed: true },
    { key: 'new_ideas_blocked', label: 'New trade creation is blocked in monitor mode', passed: true },
  ];
  const progressPercent = computeProgress(checklist);
  const summary = openIdeas.length
    ? `Monitor checked ${outcomeStats.checked} open idea(s); ${outcomeStats.updated} status update(s). No new trade ideas created.`
    : 'Monitor mode checked Supabase only. No open ideas, so no Twelve Data call was used.';
  const reasoning = usedMarketData
    ? 'Monitor mode fetched M5 candles only to check existing pending/triggered ideas for entry, TP, SL, or expiry. It did not run full setup logic and did not create new ideas.'
    : 'Monitor mode did not call Twelve Data because there were no pending or triggered ideas to check.';

  const rawPayload = {
    trigger,
    runAt: local.toISO(),
    currentPrice,
    bias: 'MONITOR',
    session: 'MONITOR',
    setRR: Number(settings.setRR || 1.5),
    pullbackContext: 'Monitor mode only',
    confirmationContext: 'Checking existing ideas only',
    keyLevels: { currentPrice },
    trade: null,
    checklist,
    reasoning,
    progressPercent,
    monitor: {
      enabled: settings.monitorEnabled,
      start: settings.monitorStart,
      end: settings.monitorEnd,
      everyMinutes: settings.monitorScanIntervalMin,
      openIdeas: openIdeas.length,
      outcomesUpdated: outcomeStats.updated,
      usedMarketData,
    },
  };

  const stateRow = {
    id: 1,
    scanner_code: SCANNER_CODE,
    pair: PAIR,
    state: 'MONITORING',
    direction: null,
    bias: 'MONITOR',
    session: 'MONITOR',
    entry: null,
    stop: null,
    target: null,
    rr: null,
    progress_percent: progressPercent,
    summary,
    key_levels: { currentPrice },
    checklist,
    reasoning,
    last_scan_time: local.toUTC().toISO(),
    raw_payload: rawPayload,
    updated_at: new Date().toISOString(),
  };

  const { error: stateError } = await supabase.from('scanner_state').upsert(stateRow);
  if (stateError) throw stateError;

  const { error: runError } = await supabase.from('scanner_runs').insert({
    scanner_code: SCANNER_CODE,
    pair: PAIR,
    state: 'MONITORING',
    progress_percent: progressPercent,
    summary,
    scan_time: local.toUTC().toISO(),
  });
  if (runError) throw runError;

  const { ideas, stats, activeIdea } = await loadIdeasAndStats(supabase);
  return {
    ok: true,
    dashboard: buildDashboardPayload(stateRow, settingsResult.isDefaultProfile ? 'DEFAULT' : 'CUSTOM', computeNextScanText(settings, local), ideas, stats, activeIdea).scanner,
  };
}

async function runScan({ trigger = 'MANUAL', force = false } = {}) {
  const supabase = createSupabaseAdmin();
  const settingsResult = await loadRuntimeSettings();
  const settings = settingsResult.settings;
  const local = nowLocal();

  if (!isDueTrigger(trigger, settings, local, force)) {
    return loadDashboardState();
  }

  const schedule = getScheduleState(settings, local);
  if (trigger === 'MONITOR' && schedule.monitorWindow && !schedule.activeWindow) {
    return runMonitorOnlyScan(supabase, settingsResult, local, trigger);
  }

  const [h1Series, m15Series, m5Series] = await Promise.all([
    fetchSeries(settings.biasTimeframe, 180),
    fetchSeries(settings.contextTimeframe, 220),
    fetchSeries(settings.triggerTimeframe, 220),
  ]);

  const h1 = lastClosed(h1Series, local);
  const m15 = lastClosed(m15Series, local);
  const m5 = lastClosed(m5Series, local);

  if (!h1.length || !m15.length || !m5.length) throw new Error('Provider returned insufficient candle data');

  await updateIdeaOutcomesIfNeeded(supabase, m5, local, settings);

  const biasObj = buildBias(h1, settings);
  const currentPrice = round(m5.at(-1)?.close);
  // Important: liquidity levels must be fixed BEFORE the recent sweep candles.
  // If the latest sweep candles are included in the level map, the target level moves with price and the scanner can appear stuck.
  const sweepLookback = Math.max(2, Number(settings.sweepLookbackCandles || 6));
  const levelContext = m15.slice(0, -sweepLookback);
  const fixedLevelCandles = levelContext.length >= 20 ? levelContext : m15.slice(0, -1);
  const meaningful = buildMeaningfulLevels(fixedLevelCandles, currentPrice, settings, local);
  const levelsReady = meaningful.levels.length > 0;
  const m15Structure = buildM15Structure(m15, settings, biasObj.bias);
  const sweepSetup = findSweepSetup(m15, meaningful.levels, biasObj, settings);
  const confirmation = findM5Confirmation(m5, sweepSetup, settings, local);
  const trade = buildTrade(sweepSetup, confirmation, settings, m5);

  const liveSession = schedule.london ? 'LONDON' : schedule.newYork ? 'NEW_YORK' : 'OFF';
  const cooldownState = await getCooldownState(supabase, settings, local);
  const cooldownReady = !cooldownState.active;

  const checklist = buildChecklist(schedule, biasObj, m15Structure, sweepSetup, confirmation, trade, cooldownReady, levelsReady);
  const progressPercent = computeProgress(checklist);
  const summaryState = buildSummaryAndState(schedule, biasObj, m15Structure, sweepSetup, confirmation, trade, cooldownReady, checklist, cooldownState);
  const publishTrade = (summaryState.state === 'BUY_IDEA' || summaryState.state === 'SELL_IDEA') && trade && cooldownReady && schedule.activeWindow;

  const pullbackContext = sweepSetup?.found
    ? `${sweepSetup.direction} sweep of ${sweepSetup.levelName} at ${round(sweepSetup.levelPrice)}`
    : sweepSetup?.near && sweepSetup?.nearest
      ? `${sweepSetup.nearest.direction} is close to ${sweepSetup.nearest.levelName} at ${round(sweepSetup.nearest.levelPrice)}`
      : 'No valid sweep reclaimed on M15';
  const confirmationContext = confirmation?.confirmed
    ? confirmation.reason
    : confirmation?.reason || 'Waiting for confirmation';
  const reasoning = [
    `Bias: ${biasObj.reason}.`,
    sweepSetup?.found
      ? `Sweep: ${sweepSetup.direction} setup through ${sweepSetup.levelName}, reclaim close ${round(sweepSetup.reclaimClose)}.`
      : `Sweep: ${sweepSetup?.reason || 'No valid sweep.'}`,
    `M15 structure: ${m15Structure.reason}.`,
    `Confirmation: ${confirmationContext}.`,
    publishTrade
      ? `Trade: pending stop entry ${trade.entry}, stop ${trade.stop}, target ${trade.target}, Set RR ${trade.rr}, buffers ${trade.buffers.mode} entry ${trade.buffers.entryBuffer} stop ${trade.buffers.stopBuffer}.`
      : summaryState.state === 'TRADE_PASSED'
        ? 'Trade: skipped setup. No entry, stop, or target is published because this is not a BUY_IDEA or SELL_IDEA.'
        : 'Trade: no valid trade structure yet.',
    cooldownState.text ? `Cooldown: ${cooldownState.text}.` : 'Cooldown: cleared.',
  ].join(' ');

  const keyLevels = {
    currentPrice,
    h1Ema50: biasObj.ema50,
    h1Atr: biasObj.atr,
    m15Atr: sweepSetup?.atr ?? null,
    m15StructureEma: m15Structure?.ema ?? null,
    m5Atr: trade?.buffers?.m5Atr ?? null,
    sweepLevel: sweepSetup?.levelPrice ?? sweepSetup?.nearest?.levelPrice ?? null,
    sweepExtreme: sweepSetup?.sweepExtreme == null ? null : round(sweepSetup.sweepExtreme),
    previousDayHigh: meaningful.daily.prevDayHigh,
    previousDayLow: meaningful.daily.prevDayLow,
    asiaHigh: meaningful.daily.asiaHigh,
    asiaLow: meaningful.daily.asiaLow,
    recentSwingHigh: meaningful.levels.find((l) => l.name === 'Recent M15 Swing High')?.price ?? null,
    recentSwingLow: meaningful.levels.find((l) => l.name === 'Recent M15 Swing Low')?.price ?? null,
    roundNumber: meaningful.levels.find((l) => l.name === 'Nearest Round')?.price ?? null,
    trigger: publishTrade ? trade?.entry ?? null : null,
  };

  const rawPayload = {
    trigger,
    runAt: local.toISO(),
    currentPrice,
    bias: biasObj.bias,
    session: liveSession,
    setRR: Number(settings.setRR || 1.5),
    cooldown: cooldownState,
    pullbackContext,
    confirmationContext,
    keyLevels,
    trade: publishTrade ? { ...trade, lifecycleLabel: trade.direction === 'BUY' ? 'BUY STOP ORDER' : 'SELL STOP ORDER' } : null,
    m15Structure,
    tradeLifecycle: trade?.lifecycle || null,
    buffers: trade?.buffers || null,
    checklist,
    reasoning,
    progressPercent,
    levelsReady,
    latestM15Time: m15.at(-1)?.datetime || null,
    nearSweep: sweepSetup?.nearest || null,
  };

  const stateRow = {
    id: 1,
    scanner_code: SCANNER_CODE,
    pair: PAIR,
    state: summaryState.state,
    direction: publishTrade ? trade?.direction || null : null,
    bias: biasObj.bias,
    session: liveSession,
    entry: publishTrade ? trade?.entry ?? null : null,
    stop: publishTrade ? trade?.stop ?? null : null,
    target: publishTrade ? trade?.target ?? null : null,
    rr: publishTrade ? trade?.rr ?? null : null,
    progress_percent: progressPercent,
    summary: summaryState.summary,
    key_levels: keyLevels,
    checklist,
    reasoning,
    last_scan_time: local.toUTC().toISO(),
    raw_payload: rawPayload,
    updated_at: new Date().toISOString(),
  };

  const { error: stateError } = await supabase.from('scanner_state').upsert(stateRow);
  if (stateError) throw stateError;

  if (publishTrade) {
    await upsertTradeIdea(supabase, local, liveSession, summaryState.state, biasObj, trade, summaryState.summary, checklist, sweepSetup, rawPayload);
  }

  const { error: runError } = await supabase.from('scanner_runs').insert({
    scanner_code: SCANNER_CODE,
    pair: PAIR,
    state: summaryState.state,
    progress_percent: progressPercent,
    summary: summaryState.summary,
    scan_time: local.toUTC().toISO(),
  });
  if (runError) throw runError;

  const { ideas, stats, activeIdea } = await loadIdeasAndStats(supabase);
  return {
    ok: true,
    dashboard: buildDashboardPayload(stateRow, settingsResult.isDefaultProfile ? 'DEFAULT' : 'CUSTOM', computeNextScanText(settings, local), ideas, stats, activeIdea).scanner,
  };
}

module.exports = {
  jsonHeaders,
  loadRuntimeSettings,
  saveRuntimeSettings,
  resetRuntimeSettings,
  loadDashboardState,
  runScan,
};
