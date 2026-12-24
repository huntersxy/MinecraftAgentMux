// Explicit intent wins over the presence of an item. Parse identifiers only;
// free-form translations belong to the assistant, not the action executor.
const verbs = [
  ['craft', /^(?:craft\b|合成)/i],
  ['obtain', /^(?:obtain\b|get\b|make\b|获取|制作)/i],
  ['mine', /^(?:mine\b|collect\b|gather\b|挖掘|挖|采集|收集)/i],
  ['build', /^(?:build\b|建造|修建)/i],
  ['sleep', /(?:\bsleep\b|睡觉)/i],
];

export function parseGoal(input) {
  const text = String(input.goal || input.objective || '').trim();
  const params = { ...input.params, ...input.target };
  for (const key of ['item','count','block','blocks','blueprint','x','y','z']) {
    if (input[key] !== undefined) params[key] = input[key];
  }
  const match = verbs.find(([,pattern]) => pattern.test(text));
  const kind = String(input.kind || match?.[0] || (params.block ? 'mine' : params.item ? 'obtain'
    : params.blueprint || params.blocks ? 'build' : 'manual')).trim().toLowerCase();
  if (match && ['craft','obtain','mine'].includes(kind)) {
    const target = text.replace(match[1], '').trim().match(/^(?:(\d+)\s*)?([a-z_][a-z0-9_:./-]*)$/i);
    if (target) {
      params[kind === 'mine' ? 'block' : 'item'] ??= target[2];
      params.count ??= Number(target[1] || 1);
    }
  }
  return { kind, params, text };
}
