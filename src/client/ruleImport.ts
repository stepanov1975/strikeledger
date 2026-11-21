import { getUnnumberedRuleLabel } from '../core/config';
import type { RuleConfig } from '../core/domain';

export type ImportedRedditRule = Pick<RuleConfig, 'id' | 'label'> & {
  redditShortName: string;
};

export type RuleImportMode = 'add-missing' | 'replace' | 'sync-labels-order';

export const nextAvailableRuleId = (usedIds: ReadonlySet<string>): string => {
  let index = 1;
  while (usedIds.has(`rule-${index}`)) {
    index += 1;
  }

  return `rule-${index}`;
};

const normalizeRuleMatchValue = (value: string): string =>
  getUnnumberedRuleLabel(value).replace(/\s+/g, ' ').toLowerCase();

export const mergeImportedRules = (
  currentRules: readonly RuleConfig[],
  importedRules: readonly ImportedRedditRule[],
  mode: RuleImportMode
): RuleConfig[] => {
  const usedIds = new Set(currentRules.map((rule) => rule.id));
  const rulesByName = new Map<string, RuleConfig[]>();
  for (const rule of currentRules) {
    const name = normalizeRuleMatchValue(rule.label);
    const matches = rulesByName.get(name);
    if (matches) {
      matches.push(rule);
    } else {
      rulesByName.set(name, [rule]);
    }
  }

  const incoming = importedRules.map((rule) => {
    const name = normalizeRuleMatchValue(rule.redditShortName);
    // Older imports could strip digits that were part of the actual rule name.
    const legacyName = rule.redditShortName
      .trim()
      .replace(/^(?:rule\s*)?\d+(?!\.\d)\s*[-:.)]?\s*/i, '')
      .trim()
      .replace(/\s+/g, ' ')
      .toLowerCase();
    return { rule, name, legacyName, exact: rulesByName.get(name) ?? [] };
  });
  const exactMatches = new Set(incoming.flatMap(({ exact }) => exact));
  const importedNames = new Set<string>();
  const matched = new Set<RuleConfig>();
  const merged = incoming.flatMap(({ rule, name, legacyName, exact }) => {
    const legacyCandidates = legacyName
      ? (rulesByName.get(legacyName) ?? [])
      : currentRules;
    const legacyLabel = legacyName ? /^rule\s+\d+\s+-\s+/i : /^rule\s+\d+$/i;
    const legacy =
      exact.length === 0 && legacyName !== name
        ? legacyCandidates.filter(({ label }) => legacyLabel.test(label.trim()))
        : [];
    const matches = exact.length ? exact : legacy;
    const ambiguousLegacy =
      legacy.length > 0 &&
      (!legacyName ||
        legacy.some((existing) => exactMatches.has(existing)) ||
        incoming.some(
          (other) =>
            other.rule !== rule &&
            other.exact.length === 0 &&
            other.legacyName === legacyName
        ));
    if (
      !name ||
      importedNames.has(name) ||
      matches.length > 1 ||
      ambiguousLegacy
    ) {
      throw new Error(
        `Resolve the ambiguous rule name "${rule.label}" before importing.`
      );
    }
    importedNames.add(name);

    const [existing] = matches;
    if (!existing) {
      if (mode === 'sync-labels-order') {
        return [];
      }

      const id = usedIds.has(rule.id) ? nextAvailableRuleId(usedIds) : rule.id;
      usedIds.add(id);
      return [{ id, label: rule.label, enabled: true }];
    }
    matched.add(existing);
    return mode === 'add-missing'
      ? []
      : [
          {
            ...existing,
            label: rule.label,
            enabled: mode === 'replace' || existing.enabled,
          },
        ];
  });

  if (mode === 'add-missing') {
    return [...currentRules, ...merged];
  }
  const unmatched = currentRules.filter((rule) => !matched.has(rule));
  return [
    ...merged,
    ...(mode === 'replace'
      ? unmatched.map((rule) => ({ ...rule, enabled: false }))
      : unmatched),
  ];
};
