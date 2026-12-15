/**
 * Print statistics: how many labels were printed per day and per saved design name.
 *
 * Stored in localStorage as { "YYYY-MM-DD": { "<design name>": count } }, by local date.
 * A label counts once it has been sent to the printer in full. Days older than KEEP_DAYS
 * are dropped when a new count is written.
 */

const STATS_KEY = 'phomymo_print_stats';
const KEEP_DAYS = 400;

/** Name used for labels printed without a saved design */
export const UNNAMED = '';

function read() {
  try {
    const data = JSON.parse(localStorage.getItem(STATS_KEY) || '{}');
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

/** Local date as YYYY-MM-DD */
export function dayKey(date = new Date()) {
  const pad = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * Count printed labels for a design.
 * @param {string|null} name - Saved design name; empty for an unsaved design
 * @param {number} count - Number of labels
 */
export function recordPrint(name, count = 1) {
  if (!(count > 0)) return;
  const data = read();
  const day = dayKey();
  const key = (name || '').trim() || UNNAMED;
  data[day] = data[day] || {};
  data[day][key] = (data[day][key] || 0) + count;

  const oldest = new Date();
  oldest.setDate(oldest.getDate() - KEEP_DAYS);
  const cutoff = dayKey(oldest);
  for (const d of Object.keys(data)) {
    if (d < cutoff) delete data[d];
  }
  try {
    localStorage.setItem(STATS_KEY, JSON.stringify(data));
  } catch (e) {
    console.warn('Could not save print statistics:', e);
  }
}

/**
 * Totals per design name for the last `days` days including today (0 = all stored days).
 * @returns {{ rows: Array<{name: string, count: number}>, total: number }} sorted by count
 */
export function getStats(days = 1) {
  const data = read();
  let from = '';
  if (days > 0) {
    const start = new Date();
    start.setDate(start.getDate() - (days - 1));
    from = dayKey(start);
  }
  const totals = new Map();
  for (const [day, names] of Object.entries(data)) {
    if (day < from || !names || typeof names !== 'object') continue;
    for (const [name, count] of Object.entries(names)) {
      if (Number.isFinite(count)) totals.set(name, (totals.get(name) || 0) + count);
    }
  }
  const rows = [...totals].map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  return { rows, total: rows.reduce((sum, r) => sum + r.count, 0) };
}

/** Labels printed on one day, per design name (for "yesterday") */
export function getDay(day) {
  const names = read()[day] || {};
  const rows = Object.entries(names).filter(([, c]) => Number.isFinite(c))
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  return { rows, total: rows.reduce((sum, r) => sum + r.count, 0) };
}

/** Remove all statistics */
export function clearStats() {
  try {
    localStorage.removeItem(STATS_KEY);
  } catch {
    // nothing stored
  }
}
