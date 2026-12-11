import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG, DEFAULT_RULE } from './config';
import { ConfigRepository, canonicalJson, sha256Hex } from './configRepository';
import type { NativeSettingsValues } from './nativeSettings';
import { FakeRedisStore } from './redisStore';

const nowMs = Date.UTC(2026, 0, 1);
const auditId = (timestampMs: number, revision: number): string =>
  `${timestampMs}~${String(revision).padStart(16, '0')}:mod-a`;

const createRepo = (nativeSettings: NativeSettingsValues = {}) => {
  const store = new FakeRedisStore();
  store.nowMs = nowMs;
  return {
    repo: new ConfigRepository(store, {
      getAll: async <T extends object = NativeSettingsValues>() =>
        nativeSettings as T,
    }),
    store,
  };
};

describe('ConfigRepository', () => {
  it('bootstraps default config when Redis is empty', async () => {
    const { repo } = createRepo();

    await expect(repo.getConfig()).resolves.toEqual(DEFAULT_CONFIG);
  });

  it('starts the native settings read while Redis config is pending', async () => {
    const store = new FakeRedisStore();
    let finishRedisRead!: (value: string | null) => void;
    vi.spyOn(store, 'get').mockReturnValueOnce(
      new Promise((resolve) => {
        finishRedisRead = resolve;
      })
    );
    let nativeReadStarted = false;
    const repo = new ConfigRepository(store, {
      async getAll<T extends object>() {
        nativeReadStarted = true;
        return { warnPoints: 7 } as T;
      },
    });

    const reading = repo.getConfig();
    const startedBeforeRedisFinished = nativeReadStarted;
    finishRedisRead(null);

    await expect(reading).resolves.toMatchObject({ actionPoints: { warn: 7 } });
    expect(startedBeforeRedisFinished).toBe(true);
  });

  it('preserves an Admin save that lands during the first config read', async () => {
    const { repo, store } = createRepo();
    const nextConfig = {
      ...DEFAULT_CONFIG,
      rules: [{ ...DEFAULT_RULE, label: 'Saved by Admin' }],
    };
    vi.spyOn(store, 'get').mockImplementationOnce(async () => {
      await expect(
        repo.saveConfig({
          expectedRevision: DEFAULT_CONFIG.revision,
          nextConfig,
          moderatorUsername: 'mod-a',
          timestampMs: nowMs,
        })
      ).resolves.toMatchObject({ status: 'saved' });
      return null;
    });

    await repo.getConfig();
    await expect(repo.getConfig()).resolves.toMatchObject({
      revision: DEFAULT_CONFIG.revision + 1,
      rules: nextConfig.rules,
    });
  });

  it('rejects a future stored schema before applying native settings', async () => {
    const { repo, store } = createRepo();
    await store.set(
      'config',
      JSON.stringify({ ...DEFAULT_CONFIG, schemaVersion: 2 })
    );

    await expect(repo.getConfig()).rejects.toThrow(
      'Stored config is invalid: schemaVersion: Unsupported config schema version 2.'
    );
  });

  it('rejects malformed stored config JSON with a clear error', async () => {
    const { repo, store } = createRepo();
    await store.set('config', '{not-json');

    await expect(repo.getConfig()).rejects.toThrow(
      'Stored config contains invalid JSON.'
    );
  });

  it('rejects structurally malformed stored config with validation details', async () => {
    const { repo, store } = createRepo();
    await store.set(
      'config',
      JSON.stringify({ ...DEFAULT_CONFIG, revision: 0, rules: undefined })
    );

    await expect(repo.getConfig()).rejects.toThrow(
      'Stored config is invalid: revision: Revision must be an integer greater than or equal to 1. rules: Rules must be an array.'
    );
  });

  it('treats blank overrides in stored version-1 rule config as defaults', async () => {
    const { repo, store } = createRepo();
    await store.set('config', JSON.stringify({
      ...DEFAULT_CONFIG,
      rules: [{ ...DEFAULT_RULE, publicTemplate: '', internalNoteTemplate: ' \n ' }],
    }));

    await expect(repo.getConfig()).resolves.toEqual(DEFAULT_CONFIG);
  });

  it('saves blank rule overrides as defaults and preserves nonblank template text', async () => {
    const { repo, store } = createRepo();
    const ruleWithTemplate = {
      id: 'rule-other',
      label: 'Other rule',
      enabled: true,
      publicTemplate: ' Text for {ruleLabel}. ',
    };
    const expectedRules = [DEFAULT_RULE, ruleWithTemplate];

    const result = await repo.saveConfig({
      expectedRevision: 1,
      moderatorUsername: 'mod-a',
      timestampMs: nowMs,
      nextConfig: {
        ...DEFAULT_CONFIG,
        rules: [
          { ...DEFAULT_RULE, publicTemplate: '   ', internalNoteTemplate: '' },
          ruleWithTemplate,
        ],
      },
    });

    expect(result).toMatchObject({
      status: 'saved',
      config: { rules: expectedRules },
    });
    await expect(repo.getConfig()).resolves.toEqual({
      ...DEFAULT_CONFIG,
      revision: 2,
      rules: expectedRules,
    });
    expect(JSON.parse((await store.get('config'))!).rules).toEqual(expectedRules);
  });

  it('overlays native install settings onto the stored rule config', async () => {
    const { repo } = createRepo({
      warnPoints: 2,
      decayIntervalDays: 14,
      userNoticesEnabled: false,
    });

    await expect(repo.getConfig()).resolves.toMatchObject({
      revision: 1,
      actionPoints: expect.objectContaining({ warn: 2 }),
      decayIntervalDays: 14,
      userNoticesEnabled: false,
      rules: [DEFAULT_RULE],
    });
  });

  it('ignores native decay intervals that exceed the active lifetime bound', async () => {
    const { repo } = createRepo({
      decayAmount: 1,
      decayIntervalDays: 37,
    });

    await expect(repo.getConfig()).resolves.toMatchObject({
      decayAmount: 1,
      decayIntervalDays: DEFAULT_CONFIG.decayIntervalDays,
    });
  });

  it('fails instead of falling back to defaults when native settings cannot be read', async () => {
    const store = new FakeRedisStore();
    const repo = new ConfigRepository(store, {
      getAll: async () => {
        throw new Error('native settings unavailable');
      },
    });

    await expect(repo.getConfig()).rejects.toThrow(
      'native settings unavailable'
    );
  });

  it('saves valid admin config with a revision bump and audit hashes', async () => {
    const { repo, store } = createRepo();
    const nextConfig = {
      ...DEFAULT_CONFIG,
      rules: [{ ...DEFAULT_RULE, label: 'Updated rule label' }],
    };

    const result = await repo.saveConfig({
      expectedRevision: DEFAULT_CONFIG.revision,
      nextConfig,
      moderatorUsername: 'mod-a',
      timestampMs: nowMs,
    });

    expect(result.status).toBe('saved');
    if (result.status !== 'saved') {
      return;
    }

    expect(result.config.revision).toBe(DEFAULT_CONFIG.revision + 1);
    expect(result.audit.changedFields).toEqual(['rules']);
    expect(result.audit.beforeHash).toBe(
      sha256Hex(canonicalJson(DEFAULT_CONFIG))
    );
    expect(store.transactionWatchKeys[0]).toEqual(['config']);
    await expect(
      store.get(`settings_audit_snapshot:${auditId(nowMs, 2)}`)
    ).resolves.not.toBeNull();
    await expect(repo.getConfig()).resolves.toMatchObject({
      revision: DEFAULT_CONFIG.revision + 1,
      rules: [expect.objectContaining({ label: 'Updated rule label' })],
    });
    await expect(
      store.get(`settings_audit:${auditId(nowMs, 2)}`)
    ).resolves.not.toBeNull();
  });

  it('rejects unknown override keys on import but keeps legacy settings readable', async () => {
    const { repo, store } = createRepo();
    const nextConfig = {
      ...DEFAULT_CONFIG,
      rules: [{ ...DEFAULT_RULE, pointOverrides: { warn: 0, warnRemove: 0 } }],
    };
    await expect(repo.saveConfig({
      expectedRevision: DEFAULT_CONFIG.revision,
      nextConfig,
      moderatorUsername: 'mod-a',
      timestampMs: nowMs,
    })).resolves.toMatchObject({
      status: 'invalid',
      issues: [{ path: 'rules.0.pointOverrides.warnRemove' }],
    });
    await expect(store.get('config')).resolves.toBeNull();
    await store.set('config', JSON.stringify(nextConfig));
    await expect(repo.getConfig()).resolves.toMatchObject({
      rules: [{ pointOverrides: { warn: 0 } }],
    });
  });

  it('reports a null imported rule as a field validation error', async () => {
    const { repo, store } = createRepo();
    const nextConfig = JSON.parse(JSON.stringify({ ...DEFAULT_CONFIG, rules: [null] }));

    await expect(repo.saveConfig({
      expectedRevision: DEFAULT_CONFIG.revision,
      nextConfig,
      moderatorUsername: 'mod-a',
      timestampMs: nowMs,
    })).resolves.toMatchObject({
      status: 'invalid',
      issues: expect.arrayContaining([
        { path: 'rules.0', message: 'Rule must be an object.' },
      ]),
    });
    await expect(store.get('config')).resolves.toBeNull();
  });

  it('ignores native-owned fields submitted through the admin save path', async () => {
    const { repo } = createRepo({ warnPoints: 7 });

    const result = await repo.saveConfig({
      expectedRevision: DEFAULT_CONFIG.revision,
      nextConfig: {
        ...DEFAULT_CONFIG,
        actionPoints: { ...DEFAULT_CONFIG.actionPoints, warn: 99 },
        rules: [{ ...DEFAULT_RULE, label: 'Rules only' }],
      },
      moderatorUsername: 'mod-a',
      timestampMs: nowMs,
    });

    expect(result).toMatchObject({
      status: 'saved',
      config: {
        actionPoints: expect.objectContaining({ warn: 7 }),
        rules: [expect.objectContaining({ label: 'Rules only' })],
      },
    });
  });

  it('rejects stale revisions and invalid config', async () => {
    const { repo } = createRepo();

    await expect(
      repo.saveConfig({
        expectedRevision: 0,
        nextConfig: DEFAULT_CONFIG,
        moderatorUsername: 'mod-a',
        timestampMs: nowMs,
      })
    ).resolves.toEqual({ status: 'conflict', currentRevision: 1 });

    await expect(
      repo.saveConfig({
        expectedRevision: 1,
        nextConfig: {
          ...DEFAULT_CONFIG,
          rules: [],
        },
        moderatorUsername: 'mod-a',
        timestampMs: nowMs,
      })
    ).resolves.toMatchObject({ status: 'invalid' });
  });

  it('rejects malformed imported config without throwing', async () => {
    const { repo } = createRepo();

    await expect(
      repo.saveConfig({
        expectedRevision: 1,
        nextConfig: {} as typeof DEFAULT_CONFIG,
        moderatorUsername: 'mod-a',
        timestampMs: nowMs,
      })
    ).resolves.toMatchObject({
      status: 'invalid',
      issues: expect.arrayContaining([
        { path: 'rules', message: 'Rules must be an array.' },
      ]),
    });
  });

  it('rejects unsupported imported schema versions', async () => {
    const { repo } = createRepo();

    await expect(
      repo.saveConfig({
        expectedRevision: 1,
        nextConfig: {
          ...DEFAULT_CONFIG,
          schemaVersion: 2 as typeof DEFAULT_CONFIG.schemaVersion,
        },
        moderatorUsername: 'mod-a',
        timestampMs: nowMs,
      })
    ).resolves.toMatchObject({
      status: 'invalid',
      issues: expect.arrayContaining([
        {
          path: 'schemaVersion',
          message: 'Unsupported config schema version 2.',
        },
      ]),
    });
  });

  it('rejects attempts to change existing rule IDs', async () => {
    const { repo } = createRepo();

    await expect(
      repo.saveConfig({
        expectedRevision: 1,
        nextConfig: {
          ...DEFAULT_CONFIG,
          rules: [
            {
              ...DEFAULT_RULE,
              id: 'rule-renamed',
            },
          ],
        },
        moderatorUsername: 'mod-a',
        timestampMs: nowMs,
      })
    ).resolves.toMatchObject({
      status: 'invalid',
      issues: expect.arrayContaining([
        {
          path: 'rules',
          message:
            'Existing rule IDs cannot be removed or changed; disable rules or edit labels instead.',
        },
      ]),
    });
  });

  it('rejects attempts to remove existing rule IDs', async () => {
    const { repo } = createRepo();
    const saved = await repo.saveConfig({
      expectedRevision: 1,
      nextConfig: {
        ...DEFAULT_CONFIG,
        rules: [
          DEFAULT_RULE,
          { id: 'rule-extra', label: 'Extra rule', enabled: true },
        ],
      },
      moderatorUsername: 'mod-a',
      timestampMs: nowMs,
    });
    expect(saved.status).toBe('saved');

    await expect(
      repo.saveConfig({
        expectedRevision: 2,
        nextConfig: {
          ...DEFAULT_CONFIG,
          revision: 2,
          rules: [DEFAULT_RULE],
        },
        moderatorUsername: 'mod-a',
        timestampMs: nowMs + 1,
      })
    ).resolves.toMatchObject({
      status: 'invalid',
      issues: expect.arrayContaining([
        {
          path: 'rules',
          message:
            'Existing rule IDs cannot be removed or changed; disable rules or edit labels instead.',
        },
      ]),
    });
  });

  it('still requires at least one enabled rule when replacing rules', async () => {
    const { repo } = createRepo();

    await expect(
      repo.saveConfig({
        expectedRevision: 1,
        nextConfig: {
          ...DEFAULT_CONFIG,
          rules: [],
        },
        moderatorUsername: 'mod-a',
        timestampMs: nowMs,
      })
    ).resolves.toMatchObject({
      status: 'invalid',
      issues: expect.arrayContaining([
        {
          path: 'rules',
          message: 'At least one rule is required.',
        },
      ]),
    });
  });

  it('keeps a separate audit record for each revision saved at the same time', async () => {
    const { repo, store } = createRepo();
    await store.set('config', JSON.stringify({ ...DEFAULT_CONFIG, revision: 8 }));
    const legacyAuditKey = `settings_audit:${nowMs}:mod-z`;
    const legacySnapshotKey = `settings_audit_snapshot:${nowMs}:mod-z`;
    await store.set(
      legacyAuditKey,
      JSON.stringify({
        moderatorUsername: 'mod-z',
        timestampMs: nowMs,
        changedFields: [],
        beforeHash: 'legacy-before',
        afterHash: 'legacy-after',
      })
    );
    await store.set(
      legacySnapshotKey,
      JSON.stringify({
        auditKey: legacyAuditKey,
        beforeConfig: '{}',
        afterConfig: '{}',
      })
    );
    await store.zAdd('settings_audit_snapshots', {
      member: legacySnapshotKey,
      score: nowMs,
    });
    for (const label of ['First edit', 'Second edit']) {
      const config = await repo.getConfig();
      await expect(
        repo.saveConfig({
          expectedRevision: config.revision,
          nextConfig: { ...config, rules: [{ ...DEFAULT_RULE, label }] },
          moderatorUsername: 'mod-a',
          timestampMs: nowMs,
        })
      ).resolves.toMatchObject({ status: 'saved' });
    }

    const records = await repo.getSettingsAudit(2);
    expect(records.map(({ timestampMs }) => timestampMs)).toEqual([nowMs, nowMs]);
    expect(records.map(({ moderatorUsername }) => moderatorUsername)).toEqual([
      'mod-a',
      'mod-a',
    ]);
    expect(records[0]?.beforeHash).toBe(records[1]?.afterHash);
    await expect(repo.getSettingsAudit()).resolves.toHaveLength(3);
    await expect(
      store.zRange('settings_audit_snapshots', 0, -1)
    ).resolves.toHaveLength(3);
  });

  it('keeps full config snapshots only for the latest twenty saves', async () => {
    const { repo, store } = createRepo();

    for (let index = 0; index < 25; index += 1) {
      const currentConfig = await repo.getConfig();
      await expect(
        repo.saveConfig({
          expectedRevision: currentConfig.revision,
          nextConfig: {
            ...currentConfig,
            rules: [{ ...DEFAULT_RULE, label: `Rule ${index}` }],
          },
          moderatorUsername: 'mod-a',
          timestampMs: nowMs + index,
        })
      ).resolves.toMatchObject({ status: 'saved' });
    }

    await expect(
      store.zRange('settings_audit_snapshots', 0, -1)
    ).resolves.toHaveLength(20);
    await expect(
      store.get(`settings_audit_snapshot:${auditId(nowMs, 2)}`)
    ).resolves.toBeNull();
    await expect(
      store.get(`settings_audit:${auditId(nowMs, 2)}`)
    ).resolves.not.toBeNull();
    await expect(
      store.get(`settings_audit_snapshot:${auditId(nowMs + 24, 26)}`)
    ).resolves.not.toBeNull();
    await expect(
      store.get(`settings_audit:${auditId(nowMs + 24, 26)}`)
    ).resolves.not.toBeNull();

    const auditRead = vi.spyOn(store, 'mGet');
    const records = await repo.getSettingsAudit();
    expect(records.map(({ timestampMs }) => timestampMs)).toEqual(
      Array.from({ length: 20 }, (_, index) => nowMs + 24 - index)
    );
    expect(auditRead).toHaveBeenCalledExactlyOnceWith(
      records.map(
        ({ timestampMs }, index) =>
          `settings_audit:${auditId(timestampMs, 26 - index)}`
      )
    );
  });

  it('returns the committed revision and audit when snapshot pruning fails', async () => {
    const { repo, store } = createRepo();
    vi.spyOn(store, 'zRange').mockRejectedValueOnce(new Error('prune unavailable'));
    const nextConfig = {
      ...DEFAULT_CONFIG,
      rules: [{ ...DEFAULT_RULE, label: 'Committed rule' }],
    };

    await expect(
      repo.saveConfig({
        expectedRevision: DEFAULT_CONFIG.revision,
        nextConfig,
        moderatorUsername: 'mod-a',
        timestampMs: nowMs,
      })
    ).resolves.toMatchObject({
      status: 'saved',
      config: { revision: DEFAULT_CONFIG.revision + 1, rules: nextConfig.rules },
    });
    await expect(repo.getConfig()).resolves.toMatchObject({
      revision: DEFAULT_CONFIG.revision + 1,
      rules: nextConfig.rules,
    });
    await expect(repo.getSettingsAudit()).resolves.toEqual([
      expect.objectContaining({ timestampMs: nowMs, changedFields: ['rules'] }),
    ]);
  });
});
