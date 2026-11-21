import { describe, expect, it } from 'vitest';
import type { RuleConfig } from '../core/domain';
import {
  mergeImportedRules,
  nextAvailableRuleId,
  type ImportedRedditRule,
  type RuleImportMode,
} from './ruleImport';

const configRule = (id: string, label: string): RuleConfig => ({
  id,
  label,
  enabled: true,
});

const redditRule = (
  id: string,
  redditShortName: string,
  label = redditShortName
): ImportedRedditRule => ({ id, label, redditShortName });

describe('mergeImportedRules', () => {
  const matchingRule = {
    ...configRule('rule-1', 'Rule 1 - Off topic'),
    enabled: false,
    pointOverrides: { warn: 8 },
    publicTemplate: 'Public template',
    internalNoteTemplate: 'Mod note template',
  };
  const localRule = configRule('rule-2', 'Local rule');
  const current = [matchingRule, localRule];
  const imported = [
    redditRule('rule-1', 'Spam', 'Rule 1 - Spam'),
    redditRule('rule-2', 'Rule 2: OFF   TOPIC', 'Rule 2 - OFF   TOPIC'),
  ];
  const newRule = configRule('rule-3', imported[0]!.label);
  const relabeledRule = { ...matchingRule, label: imported[1]!.label };

  it.each<[RuleImportMode, RuleConfig[]]>([
    ['add-missing', [...current, newRule]],
    [
      'replace',
      [
        newRule,
        { ...relabeledRule, enabled: true },
        { ...localRule, enabled: false },
      ],
    ],
    ['sync-labels-order', [relabeledRule, localRule]],
  ])('preserves rule identity and applies %s semantics', (mode, expected) => {
    expect(mergeImportedRules(current, imported, mode)).toEqual(expected);
    expect(matchingRule.enabled).toBe(false);
    expect(matchingRule.label).toBe('Rule 1 - Off topic');
    expect(localRule.enabled).toBe(true);
  });

  it('reserves each newly allocated ID before choosing the next one', () => {
    const saved = [
      configRule('rule-1', 'Local'),
      configRule('rule-3', 'Another'),
    ];
    const incoming = [
      redditRule('rule-1', 'Spam'),
      redditRule('rule-2', 'Harassment'),
    ];
    const nextId = nextAvailableRuleId(new Set(saved.map(({ id }) => id)));
    expect(nextId).toBe('rule-2');
    expect(mergeImportedRules(saved, incoming, 'add-missing')).toEqual([
      ...saved,
      configRule(nextId, 'Spam'),
      configRule('rule-4', 'Harassment'),
    ]);
  });

  it('prefers the exact match over a legacy label', () => {
    const legacy = configRule('rule-3', 'Rule 3 - + only');
    const exact = configRule('rule-4', 'Rule 4 - 18+ only');
    const incoming = redditRule('rule-1', '18+ only', 'Rule 1 - 18+ only');

    expect(
      mergeImportedRules([legacy, exact], [incoming], 'sync-labels-order')
    ).toEqual([{ ...exact, label: incoming.label }, legacy]);
  });

  it('limits the legacy fallback to previously numbered labels', () => {
    const numbered = configRule('rule-3', 'Rule 3 - + only');
    const local = configRule('rule-4', '+ only');
    const incoming = redditRule('rule-1', '18+ only', 'Rule 1 - 18+ only');

    expect(
      mergeImportedRules([local, numbered], [incoming], 'sync-labels-order')
    ).toEqual([{ ...numbered, label: incoming.label }, local]);
  });

  it.each<[string, RuleConfig[], ImportedRedditRule[]]>([
    [
      'duplicate incoming names after normalization',
      [],
      [
        redditRule('new-1', 'Off topic'),
        redditRule('new-2', 'Rule 2: OFF   TOPIC'),
      ],
    ],
    [
      'duplicate existing names after normalization',
      [
        configRule('rule-1', 'Rule 1 - Off topic'),
        configRule('rule-2', 'off topic'),
      ],
      [redditRule('new-1', 'Off topic')],
    ],
    [
      'a legacy match reserved by an exact match',
      [configRule('rule-1', 'Rule 1 - + only')],
      [redditRule('new-1', '18+ only'), redditRule('new-2', '+ only')],
    ],
    [
      'two incoming names with the same legacy match',
      [configRule('rule-1', 'Rule 1 - + only')],
      [redditRule('new-1', '18+ only'), redditRule('new-2', '21+ only')],
    ],
    [
      'a numeric name and a legacy label with no name',
      [configRule('rule-1', 'Rule 1')],
      [redditRule('new-1', '18')],
    ],
    ['a blank incoming name', [], [redditRule('new-1', '   ')]],
  ])('rejects %s', (_description, rules, incoming) => {
    expect(() => mergeImportedRules(rules, incoming, 'replace')).toThrow(
      'Resolve the ambiguous rule name'
    );
  });
});
