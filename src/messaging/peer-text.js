// Keep human-readable metadata on one line; it never carries authorization.
export function oneLine(value, max = 500) {
  return String(value ?? '').replace(/[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]+/gu, ' ')
    .replace(/\s{2,}/g, ' ').trim().slice(0, max);
}

export function quotedPeerBody(text) {
  // Also neutralise the pre-rename [session-link] header, which older
  // transcripts still contain.
  return text.replace(/^(\s*)\[(opencrew|session-link)\]/gm, '$1[quoted $2]');
}

export function isArchived(info) {
  return info?.time?.archived !== undefined && info?.time?.archived !== null;
}
