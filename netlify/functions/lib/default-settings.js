const DEFAULT_SETTINGS = {
  pair: 'XAUUSD',
  symbol: 'XAU/USD',
  biasTimeframe: '1h',
  contextTimeframe: '15min',
  triggerTimeframe: '5min',
  londonSession: { start: '08:00', end: '10:00' },
  newYorkSession: { start: '13:30', end: '15:00' },
  activeScanIntervalMin: 5,
  weekendScanning: false,
  monitorEnabled: true,
  monitorStart: '17:00',
  monitorEnd: '22:00',
  monitorScanIntervalMin: 60,
  h1EmaLength: 50,
  h1FlatAtrFraction: 0.04,
  m15StructureEnabled: false,
  m15StructureEmaLength: 20,
  sweepLookbackCandles: 4,
  recentSwingLookback: 24,
  m5ConfirmationLookback: 6,
  useAtrBuffers: true,
  m5EntryBuffer: 0.2,
  stopBuffer: 0.35,
  entryAtrFraction: 0.08,
  stopAtrFraction: 0.15,
  minSweepDistanceAtrFraction: 0.04,
  nearSweepAtrFraction: 0.35,
  pendingExpiryMinutes: 180,
  triggeredExpiryMinutes: 360,
  setRR: 1.5,
  tradeCooldownMinutes: 30,
};

function clampRR(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_SETTINGS.setRR;
  return Math.max(1.1, Math.min(5, Number(n.toFixed(1))));
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function clampNumber(value, fallback, min, max, digits = 3) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Number(Math.max(min, Math.min(max, n)).toFixed(digits));
}

function clampFiveMinuteInterval(value, fallback, min, max) {
  const n = clampInt(value, fallback, min, max);
  return Math.max(min, Math.min(max, Math.round(n / 5) * 5));
}

function asBool(value, fallback = false) {
  if (value === true || value === 'true' || value === 'on' || value === 1 || value === '1') return true;
  if (value === false || value === 'false' || value === 'off' || value === 0 || value === '0') return false;
  return fallback;
}

function mergeSettings(stored = {}) {
  const merged = {
    ...DEFAULT_SETTINGS,
    ...stored,
    londonSession: stored?.londonSession?.start && stored?.londonSession?.end ? stored.londonSession : DEFAULT_SETTINGS.londonSession,
    newYorkSession: stored?.newYorkSession?.start && stored?.newYorkSession?.end ? stored.newYorkSession : DEFAULT_SETTINGS.newYorkSession,
  };

  merged.monitorEnabled = asBool(merged.monitorEnabled, DEFAULT_SETTINGS.monitorEnabled);
  merged.weekendScanning = asBool(merged.weekendScanning, DEFAULT_SETTINGS.weekendScanning);
  merged.m15StructureEnabled = asBool(merged.m15StructureEnabled, DEFAULT_SETTINGS.m15StructureEnabled);
  merged.useAtrBuffers = asBool(merged.useAtrBuffers, DEFAULT_SETTINGS.useAtrBuffers);
  merged.activeScanIntervalMin = clampFiveMinuteInterval(merged.activeScanIntervalMin, 5, 5, 60);
  merged.monitorScanIntervalMin = clampFiveMinuteInterval(merged.monitorScanIntervalMin, 60, 5, 240);
  merged.h1EmaLength = clampInt(merged.h1EmaLength, 50, 10, 200);
  merged.m15StructureEmaLength = clampInt(merged.m15StructureEmaLength, 20, 5, 80);
  merged.sweepLookbackCandles = clampInt(merged.sweepLookbackCandles, 4, 1, 10);
  merged.recentSwingLookback = clampInt(merged.recentSwingLookback, 24, 8, 100);
  merged.m5ConfirmationLookback = clampInt(merged.m5ConfirmationLookback, 6, 2, 20);
  merged.pendingExpiryMinutes = clampFiveMinuteInterval(merged.pendingExpiryMinutes, 180, 15, 720);
  merged.triggeredExpiryMinutes = clampFiveMinuteInterval(merged.triggeredExpiryMinutes, 360, 30, 1440);
  merged.setRR = clampRR(merged.setRR);
  merged.tradeCooldownMinutes = clampFiveMinuteInterval(merged.tradeCooldownMinutes, 30, 0, 60);
  merged.h1FlatAtrFraction = clampNumber(merged.h1FlatAtrFraction, DEFAULT_SETTINGS.h1FlatAtrFraction, 0, 1);
  merged.m5EntryBuffer = clampNumber(merged.m5EntryBuffer, DEFAULT_SETTINGS.m5EntryBuffer, 0, 10, 2);
  merged.stopBuffer = clampNumber(merged.stopBuffer, DEFAULT_SETTINGS.stopBuffer, 0, 20, 2);
  merged.entryAtrFraction = clampNumber(merged.entryAtrFraction, DEFAULT_SETTINGS.entryAtrFraction, 0, 1, 3);
  merged.stopAtrFraction = clampNumber(merged.stopAtrFraction, DEFAULT_SETTINGS.stopAtrFraction, 0, 2, 3);
  merged.minSweepDistanceAtrFraction = clampNumber(merged.minSweepDistanceAtrFraction, DEFAULT_SETTINGS.minSweepDistanceAtrFraction, 0, 1);
  merged.nearSweepAtrFraction = clampNumber(merged.nearSweepAtrFraction, DEFAULT_SETTINGS.nearSweepAtrFraction, 0, 2);

  return merged;
}

module.exports = {
  DEFAULT_SETTINGS,
  mergeSettings,
};
