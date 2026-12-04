// Small text helpers shared across modules.

/** Collapse whitespace to single spaces and trim. */
export function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Cut to at most `max` characters (code points), adding `…` when cut. */
export function truncate(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, Math.max(0, max - 1)).join('') + '…';
}

/** ASCII slug for branch and directory names; falls back to `task`. */
export function slugify(text: string, max = 40): string {
  const slug = text
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/g, '');
  return slug || 'task';
}

const TAG_RULES: Array<[string, RegExp]> = [
  ['fix', /(^|[^a-z])(fix|fixed|bug|hotfix)([^a-z]|$)|修复|修了|修正|缺陷|报错/i],
  ['feat', /(^|[^a-z])(feat|feature|add|added|implement(ed)?)([^a-z]|$)|新增|实现|支持了|加了|上线/i],
  ['refactor', /(^|[^a-z])refactor([^a-z]|$)|重构/i],
  ['test', /(^|[^a-z])tests?([^a-z]|$)|测试|用例/i],
  ['docs', /(^|[^a-z])docs?([^a-z]|$)|文档|README/i],
];

/** Guess work tags from a sentence or commit subject. */
export function inferTags(text: string): string[] {
  return TAG_RULES.filter(([, re]) => re.test(text)).map(([tag]) => tag);
}
