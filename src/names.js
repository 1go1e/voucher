// Output file name check ("naming fence").
// A target repo can declare its own rules in tools/naming-rules.json on its default branch:
//   { "md_suffixes": ["A","D"], "md_name": "<regex with a named group x>", "md_exempt": ["<regex>", ...] }
// When a stamp names a .md output in that repo, the file name must match md_name and its class
// suffix (the x group, e.g. _A.md) must be one of md_suffixes. No rules file -> no check.
// GitHub errors never block a stamp (the audit still checks the output itself).
import { ghFile } from './github.js';

export const NAME_RULES_PATH = 'tools/naming-rules.json';
const TTL_MS = 10 * 60 * 1000;
const cache = new Map(); // repo -> { at, rules|null }

export function resetNameRules() { cache.clear(); }

async function rulesFor(env, repo) {
  const hit = cache.get(repo);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.rules;
  const f = await ghFile(env, repo, NAME_RULES_PATH);
  if (f.error) return null; // unknown: don't cache, don't block
  let rules = null;
  if (!f.missing) {
    try {
      const j = JSON.parse(new TextDecoder().decode(f.bytes));
      if (Array.isArray(j.md_suffixes) && j.md_suffixes.length) {
        rules = {
          suffixes: j.md_suffixes.map(String),
          name: j.md_name ? new RegExp(String(j.md_name).replace(/\(\?P</g, '(?<')) : null,
          exempt: (j.md_exempt || []).map((p) => new RegExp(String(p))),
        };
      }
    } catch { rules = null; }
  }
  cache.set(repo, { at: Date.now(), rules });
  return rules;
}

// Returns null when the name is fine (or unchecked), else a short problem string.
export async function outputNameProblem(env, repo, path) {
  if (!repo || !path || path === '-' || !path.endsWith('.md')) return null;
  const rules = await rulesFor(env, repo);
  if (!rules) return null;
  if (rules.exempt.some((r) => r.test(path))) return null;
  const base = path.split('/').pop();
  const allowed = rules.suffixes.join('/');
  let x = null;
  if (rules.name) {
    const m = rules.name.exec(base);
    if (!m) return `output ${base} does not follow ${repo} naming rules (YYYYMMDD-HHMM_author_topic_X.md, X in ${allowed})`;
    x = m.groups && m.groups.x;
  }
  if (x == null) { const m = /_([A-Za-z])\.md$/.exec(base); x = m ? m[1] : null; }
  if (!x || !rules.suffixes.includes(x)) return `output ${base}: class suffix must be one of ${allowed} in ${repo}`;
  return null;
}
