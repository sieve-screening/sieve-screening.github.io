export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function collectRanges(text, terms, cls, priority) {
  const ranges = [];
  for (const rawTerm of terms || []) {
    const term = String(rawTerm || '').trim();
    if (!term || term.length < 2) continue;
    const startB = /^[a-z0-9_]/i.test(term) ? '\\b' : '';
    const endB = /[a-z0-9_]$/i.test(term) ? '\\b' : '';
    const rx = new RegExp(`${startB}${escapeRegex(term)}${endB}`, 'gi');
    let m;
    while ((m = rx.exec(text)) !== null) {
      if (m[0].length === 0) break;
      ranges.push({ start: m.index, end: m.index + m[0].length, cls, priority });
    }
  }
  return ranges;
}

/** What each kind of AI mark means, also for people who cannot tell the colours apart. */
export const EVIDENCE_SIDES = { include: 'for including', exclude: 'against including', unclear: 'unclear' };

/** Splits the text at every edge, so that a word can carry several marks at once. */
function paint(text, ranges) {
  const edges = [...new Set([0, text.length, ...ranges.flatMap((r) => [r.start, r.end])])].sort((a, b) => a - b);
  return edges.slice(0, -1).map((from, i) => {
    const part = escapeHtml(text.slice(from, edges[i + 1]));
    const over = ranges.filter((r) => r.start <= from && r.end >= edges[i + 1]);
    if (!over.length) return part;
    const evidence = over.find((r) => r.supports);
    const sign = evidence && evidence.start === from ? `<sup class="ev-sign">${{ include: '+', exclude: '−' }[evidence.supports] || '?'}</sup>` : '';
    return `<mark class="${[...new Set(over.map((r) => r.cls))].join(' ')}"${evidence ? ` title="The AI pointed to this: ${EVIDENCE_SIDES[evidence.supports] || 'unclear'}"` : ''}>${sign}${part}</mark>`;
  }).join('');
}

/** marks are the parts that the AI pointed to in this text: { start, end, supports }. */
export function highlightText(text, { includeWords = [], excludeWords = [], phase1Phrases = [], marks = [] } = {}) {
  const raw = String(text || '');
  if (!raw) return '<em class="muted">No abstract available.</em>';

  const allRanges = [
    ...collectRanges(raw, includeWords, 'hl-inc', 1),
    ...collectRanges(raw, excludeWords, 'hl-exc', 2),
    ...collectRanges(raw, phase1Phrases, 'hl-p1', 3)
  ];
  const evidence = marks.map((m) => ({ ...m, cls: `hl-ev hl-ev-${m.supports}` }));

  // Sort by start ascending, then highest priority descending, then longest descending
  allRanges.sort((a, b) => a.start - b.start || b.priority - a.priority || (b.end - b.start) - (a.end - a.start));

  const chosen = [];
  let cursor = 0;
  for (const r of allRanges) {
    if (r.start >= cursor) {
      chosen.push(r);
      cursor = r.end;
    }
  }

  return paint(raw, [...evidence, ...chosen]);
}
