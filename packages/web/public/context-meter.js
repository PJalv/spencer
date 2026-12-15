/**
 * How full Spencer's model context is, and what its compaction is doing, as text for the owner view.
 * Pure: `context` and `compaction` are the `OwnerRunState` fields of the same names.
 */

/** 1234 → "1.2k", 530000 → "530k", 1000000 → "1M". */
export function fmtTokens(n) {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return `${m >= 10 || Number.isInteger(m) ? Math.round(m) : m.toFixed(1)}M`;
  }
  if (n >= 10_000) return `${Math.round(n / 1000)}k`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(Math.round(n));
}

/**
 * The meter's view model, or null before the first measurement.
 * level: "ok" below 75% of the compaction point, "warn" up to it, "full" at or past it.
 */
export function contextMeter(context) {
  if (!context || !Number.isFinite(context.tokens)) return null;
  const { tokens, window = 0, compactAt = 0, model = "" } = context;
  const pct = window > 0 ? Math.min(100, Math.round((tokens / window) * 100)) : null;
  const level = compactAt > 0 && tokens >= compactAt ? "full" : compactAt > 0 && tokens >= compactAt * 0.75 ? "warn" : "ok";
  const label = window > 0 ? `${fmtTokens(tokens)} / ${fmtTokens(window)}` : `${fmtTokens(tokens)} tokens`;
  const parts = [
    window > 0 ? `Context: about ${fmtTokens(tokens)} of ${fmtTokens(window)} tokens (${pct}%)` : `Context: about ${fmtTokens(tokens)} tokens`,
    model ? `Model: ${model}` : "",
    compactAt > 0 ? `Spencer summarizes the earlier conversation at about ${fmtTokens(compactAt)} tokens.` : "",
  ].filter(Boolean);
  return { pct, level, label, title: parts.join("\n") };
}

/** The compaction banner's text and tone, or null when there is nothing to show. */
export function compactionBanner(compaction, now = Date.now()) {
  if (!compaction) return null;
  if (compaction.active) {
    let text = compaction.trigger === "manual" ? "Summarizing the earlier conversation…" : "Summarizing the earlier conversation to make room…";
    if (compaction.parts?.total > 1) text += ` Part ${Math.min(compaction.parts.done + 1, compaction.parts.total)} of ${compaction.parts.total}.`;
    if (compaction.retryAt) {
      const secs = Math.max(0, Math.round((compaction.retryAt - now) / 1000));
      text += ` Retrying in ${secs}s${compaction.retryError ? ` after: ${compaction.retryError}` : ""}.`;
    }
    return { tone: "busy", text, retry: false };
  }
  if (compaction.failure) {
    return { tone: "bad", text: `Summarizing the earlier conversation failed: ${compaction.failure}`, retry: true };
  }
  return null;
}
