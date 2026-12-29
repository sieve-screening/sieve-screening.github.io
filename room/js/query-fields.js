/**
 * What conditions and filters can ask about a paper. The server and the page
 * both use this file, so the choices on screen always match what is checked.
 *
 * type:    text, list, number or choice
 * record:  a detail of the paper itself. Only these can be used in a screening
 *          condition, because decisions and labels depend on the conditions.
 * known:   an empty value is a fact ("no labels"), not missing information.
 */
export const FIELDS = [
  { key: 'title_abstract', label: 'Title or abstract', type: 'text', record: true },
  { key: 'title', label: 'Title', type: 'text', record: true },
  { key: 'abstract', label: 'Abstract', type: 'text', record: true },
  { key: 'year', label: 'Year', type: 'number', record: true, words: { lt: 'is before', lte: 'is up to', gt: 'is after', gte: 'is from' } },
  { key: 'languages', label: 'Language', type: 'list', record: true, hint: 'e.g. English; French' },
  { key: 'journal', label: 'Journal', type: 'text', record: true },
  { key: 'pub_types', label: 'Publication type', type: 'list', record: true, hint: 'e.g. Letter; Editorial' },
  { key: 'keywords', label: 'Keywords', type: 'list', record: true },
  { key: 'authors', label: 'Authors', type: 'list', record: true },
  { key: 'doi', label: 'DOI', type: 'text', record: true },
  { key: 'external_id', label: 'Database ID', type: 'text', record: true },
  { key: 'source_filename', label: 'Source file', type: 'text', record: true },
  {
    key: 'status', label: 'Decision', type: 'choice', known: true,
    choices: [['included', 'Included'], ['maybe', 'Maybe'], ['excluded', 'Excluded'], ['undetermined', 'Undetermined'], ['unscreened', 'Unscreened']]
  },
  { key: 'reason', label: 'Exclusion reason', type: 'text', known: true },
  { key: 'labels', label: 'Labels', type: 'list', known: true },
  { key: 'phase', label: 'Decided by', type: 'choice', known: true, choices: [['phase1_exact', 'Rule'], ['phase2_ai', 'AI'], ['human', 'Person'], ['unscreened', 'Nobody yet']] },
  { key: 'confidence', label: 'AI confidence (%)', type: 'number' },
  { key: 'quick_score', label: 'Quick score (0-100)', type: 'number' },
  { key: 'human_locked', label: 'Locked by a person', type: 'choice', known: true, choices: [['yes', 'Yes'], ['no', 'No']] },
  { key: 'human_notes', label: 'Notes', type: 'text', known: true }
];

export const FIELD = Object.fromEntries(FIELDS.map((f) => [f.key, f]));

const MISSING = { empty: 'is missing', not_empty: 'is present' };
export const OPERATORS = {
  text: { contains: 'contains', not_contains: 'does not contain', is: 'is exactly', is_not: 'is not', ...MISSING },
  list: { is: 'includes', is_not: 'does not include', contains: 'mentions', not_contains: 'does not mention', ...MISSING },
  number: { lt: 'is below', lte: 'is at most', gt: 'is above', gte: 'is at least', is: 'is', is_not: 'is not', ...MISSING },
  choice: { is: 'is', is_not: 'is not' }
};

export const needsValue = (op) => op !== 'empty' && op !== 'not_empty';
export const operatorsOf = (field) => Object.entries({ ...OPERATORS[field.type], ...field.words });

/** One rule as a phrase, such as: Year is before 2010. */
export function describeRule({ field: key, op, values = [] }) {
  const field = FIELD[key];
  const verb = field.words?.[op] || OPERATORS[field.type][op];
  if (!needsValue(op)) return `${field.label} ${verb}`;
  const names = Object.fromEntries(field.choices || []);
  const shown = values.map((v) => names[v] || (field.type === 'number' ? String(v) : `"${v}"`));
  return `${field.label} ${verb} ${shown.join(' or ')}`;
}

/** A whole group as a sentence, with brackets around groups inside it. */
export function describeQuery({ match, rules }) {
  return rules
    .map((r) => (r.rules ? (r.rules.length > 1 ? `(${describeQuery(r)})` : describeQuery(r)) : describeRule(r)))
    .join(match === 'any' ? ' OR ' : ' AND ');
}

/** What a condition does, in one sentence. */
export function describeCondition(c) {
  const result = { exclude: `exclude as "${c.reason}"`, maybe: 'send to Maybe', label: `add the label "${c.reason}"` }[c.result];
  if (c.type === 'question') return `If the AI answers ${c.apply_when} to "${c.question}", ${result}`;
  return `If ${describeQuery(c.when)}, ${result}`;
}
