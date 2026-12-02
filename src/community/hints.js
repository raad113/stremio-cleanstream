/**
 * Editor hints: possible scenes found by an app, kept per copy (refId) and per
 * source: "subtitle" (sound notes in a hearing-impaired subtitle) or "ai" (the
 * picture checked by NudeNet while an editor watched). A newer list replaces
 * only the older list of the same copy and source.
 */

const sourceOf = entry => (entry && entry.source === 'ai' ? 'ai' : 'subtitle');

/** [stored] with [entry] in front, replacing the list of the same copy and source. */
function mergeHintEntries(stored, entry, maxEntries) {
  const rest = (stored || []).filter(e => !(e.refId === entry.refId && sourceOf(e) === sourceOf(entry)));
  return [entry, ...rest].slice(0, maxEntries);
}

/** Remove and return the hint of copy [refId] starting at [startMs], from any of its lists. */
function takeHint(stored, refId, startMs) {
  for (const entry of stored || []) {
    if (entry.refId !== refId) continue;
    const hint = (entry.hints || []).find(h => h.startMs === startMs);
    if (hint) {
      entry.hints = entry.hints.filter(h => h !== hint);
      return hint;
    }
  }
  return null;
}

module.exports = { mergeHintEntries, takeHint, sourceOf };
