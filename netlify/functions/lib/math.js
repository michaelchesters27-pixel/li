function round(value, digits = 2) {
  if (value == null || !Number.isFinite(value)) return null;
  return Number(value.toFixed(digits));
}

function ema(values, length) {
  if (!Array.isArray(values) || values.length < length) return [];
  const alpha = 2 / (length + 1);
  const out = [];
  let prev = values.slice(0, length).reduce((sum, v) => sum + v, 0) / length;
  for (let i = 0; i < values.length; i += 1) {
    if (i < length - 1) {
      out.push(null);
      continue;
    }
    if (i === length - 1) {
      out.push(prev);
      continue;
    }
    prev = values[i] * alpha + prev * (1 - alpha);
    out.push(prev);
  }
  return out;
}

function atr(candles, length = 14) {
  if (!Array.isArray(candles) || candles.length < length + 1) return [];
  const trs = candles.map((candle, idx) => {
    if (idx === 0) return candle.high - candle.low;
    const prevClose = candles[idx - 1].close;
    return Math.max(
      candle.high - candle.low,
      Math.abs(candle.high - prevClose),
      Math.abs(candle.low - prevClose)
    );
  });
  return ema(trs, length).map((v) => (v == null ? null : v));
}

function clamp(n, min, max) {
  return Math.max(min, Math.min(max, n));
}

module.exports = {
  round,
  ema,
  atr,
  clamp,
};
