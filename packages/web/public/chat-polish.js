// Only offer links supported by the existing invite parser and Join form.
export function inviteLinks(text) {
  const matches = String(text).match(/https?:\/\/[^\s<>"'`]+/g) ?? [];
  return [...new Set(matches.map((s) => s.replace(/[.,;:!?)\]}]+$/, "")).filter((s) => {
    try {
      const u = new URL(s);
      return !u.username && !u.password && /^\/i\/[A-Za-z0-9_-]{22}\/?$/.test(u.pathname) && /^#[A-Za-z0-9_-]{43}$/.test(u.hash);
    } catch { return false; }
  }))];
}

export function suppressQuietNotice(previous, message) {
  return !!previous && !previous.mine && !message.mine && previous.from === message.from && !!message.note && previous.note === message.note;
}

/** Consecutive messages closer than this may share one header. */
export const GROUP_MS = 2 * 60_000;

/**
 * Whether `message` continues the turn of `previous` under the same header. It does only for a quick burst from the
 * same speaker: not after the previous message ended the exchange, not when one of them was sent on its own (a
 * follow-up) and the other was not, and not when it answers something other than the message right above.
 */
export function continuesTurn(previous, message) {
  if (!previous || previous.type !== "chat" || message.type !== "chat") return false;
  if (previous.from !== message.from || (previous.by ?? "") !== (message.by ?? "")) return false;
  if (!(message.ts - previous.ts < GROUP_MS)) return false;
  if (previous.final) return false;
  if ((previous.origin === "agent-followup") !== (message.origin === "agent-followup")) return false;
  return !message.replyTo || message.replyTo === previous.id;
}
