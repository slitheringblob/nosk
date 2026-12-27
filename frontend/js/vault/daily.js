// Daily notes, named the way the vault already names them (core/daily.blood). Patterns use
// Obsidian/moment tokens (YYYY, YY, MMMM, MMM, MM, M, DD, D, dddd, ddd; [text] is literal) and
// may contain folders, e.g. "MMM-YY/DMMMYY" for Worklog/Nov-25/12Nov25.md.
import { matchesPattern } from './core.js';

export { applyTemplate, dailyPath, detectDaily, formatDate } from './core.js';

/** Tests paths written with `pattern` (relative to the daily folder, no .md). */
export const patternMatcher = (pattern) => ({ test: (name) => matchesPattern(pattern, name) });
