import { canonicalJson, sha256Hex } from './canonicalJson';
import {
  DEFAULT_CONFIG,
  normalizeRuleTemplates,
  validateConfig,
  type ConfigValidationIssue,
} from './config';
import type { StrikeLedgerConfig } from './domain';
import {
  applyNativeSettings,
  toRedisOwnedConfig,
  type NativeSettingsProvider,
  type NativeSettingsValues,
} from './nativeSettings';
import { logError } from './logging';
import type { RedisStore } from './redisStore';

export type SettingsAuditRecord = {
  moderatorUsername: string;
  timestampMs: number;
  changedFields: string[];
  beforeHash: string;
  afterHash: string;
};

export type SettingsAuditSnapshotRecord = {
  auditKey: string;
  beforeConfig: string;
  afterConfig: string;
};

export type SaveConfigRequest = {
  expectedRevision: number;
  nextConfig: StrikeLedgerConfig;
  moderatorUsername: string;
  timestampMs: number;
};

export type SaveConfigResult =
  | { status: 'saved'; config: StrikeLedgerConfig; audit: SettingsAuditRecord }
  | { status: 'conflict'; currentRevision: number }
  | { status: 'invalid'; issues: ConfigValidationIssue[] };

export const configKey = 'config';
const settingsAuditPrefix = 'settings_audit:';
const settingsAuditSnapshotPrefix = 'settings_audit_snapshot:';
const settingsAuditSnapshotIndexKey = 'settings_audit_snapshots';
const SETTINGS_AUDIT_SNAPSHOT_LIMIT = 20;
const SETTINGS_AUDIT_RECORD_TTL_MS = 365 * 24 * 60 * 60 * 1000;

const parseJson = <T>(raw: string | null): T | null =>
  raw === null ? null : (JSON.parse(raw) as T);

export { canonicalJson, sha256Hex };

const changedTopLevelFields = (
  beforeConfig: StrikeLedgerConfig,
  afterConfig: StrikeLedgerConfig
): string[] => {
  const before = beforeConfig as unknown as Record<string, unknown>;
  const after = afterConfig as unknown as Record<string, unknown>;
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  keys.delete('revision');

  return Array.from(keys)
    .filter((key) => canonicalJson(before[key]) !== canonicalJson(after[key]))
    .sort((left, right) => left.localeCompare(right));
};

const validateRuleIdImmutability = (
  currentConfig: StrikeLedgerConfig,
  nextConfig: StrikeLedgerConfig
): ConfigValidationIssue[] => {
  if (!Array.isArray(currentConfig.rules) || !Array.isArray(nextConfig.rules)) {
    return [];
  }

  const nextRuleIds = new Set(nextConfig.rules.map((rule) => rule.id));
  const hasMissingExistingRule = currentConfig.rules.some(
    (rule) => !nextRuleIds.has(rule.id)
  );

  return hasMissingExistingRule
    ? [
        {
          path: 'rules',
          message:
            'Existing rule IDs cannot be removed or changed; disable rules or edit labels instead.',
        },
      ]
    : [];
};

export class ConfigRepository {
  constructor(
    private readonly store: RedisStore,
    private readonly nativeSettings?: NativeSettingsProvider
  ) {}

  private async getNativeSettingsValues(): Promise<NativeSettingsValues> {
    if (!this.nativeSettings) {
      return {};
    }

    try {
      return await this.nativeSettings.getAll<NativeSettingsValues>();
    } catch (error) {
      logError('config.native_settings_read_failed', {}, error);
      throw error;
    }
  }

  private async getStoredConfig(): Promise<StrikeLedgerConfig> {
    const rawStoredConfig = await this.store.get(configKey);
    if (rawStoredConfig !== null) {
      let storedConfig: unknown;
      try {
        storedConfig = JSON.parse(rawStoredConfig);
      } catch {
        throw new Error('Stored config contains invalid JSON.');
      }

      const issues = validateConfig(storedConfig, 'stored');
      if (issues.length > 0) {
        throw new Error(
          `Stored config is invalid: ${issues
            .map((issue) => `${issue.path}: ${issue.message}`)
            .join(' ')}`
        );
      }

      const config = storedConfig as StrikeLedgerConfig;
      return { ...config, rules: config.rules.map(normalizeRuleTemplates) };
    }

    return toRedisOwnedConfig(DEFAULT_CONFIG);
  }

  async getConfig(): Promise<StrikeLedgerConfig> {
    const [storedConfig, nativeSettings] = await Promise.all([
      this.getStoredConfig(),
      this.getNativeSettingsValues(),
    ]);
    return applyNativeSettings(storedConfig, nativeSettings);
  }

  async saveConfig(request: SaveConfigRequest): Promise<SaveConfigResult> {
    const nativeSettings = await this.getNativeSettingsValues();
    const result = await this.store.runTransaction(
      [configKey],
      async (): Promise<SaveConfigResult> => {
        const currentConfig = toRedisOwnedConfig(
          parseJson<StrikeLedgerConfig>(await this.store.get(configKey)) ??
            DEFAULT_CONFIG
        );
        if (currentConfig.revision !== request.expectedRevision) {
          return {
            status: 'conflict',
            currentRevision: currentConfig.revision,
          };
        }

        const candidate = toRedisOwnedConfig({
          ...request.nextConfig,
          revision: currentConfig.revision + 1,
        });
        const effectiveCandidate = applyNativeSettings(
          candidate,
          nativeSettings
        );
        const validationIssues = validateConfig(effectiveCandidate);
        const issues =
          validationIssues.length > 0
            ? validationIssues
            : validateRuleIdImmutability(currentConfig, candidate);
        if (issues.length > 0) {
          return { status: 'invalid', issues };
        }

        const rules = candidate.rules.map(normalizeRuleTemplates);
        const nextConfig = { ...candidate, rules };
        const beforeConfig = canonicalJson(currentConfig);
        const afterConfig = canonicalJson(nextConfig);
        // The separator puts current keys after legacy keys at the same score.
        // Fixed-width revisions then put newer saves first in reverse rank order.
        const revision = String(nextConfig.revision).padStart(16, '0');
        const auditId = `${request.timestampMs}~${revision}:${request.moderatorUsername}`;
        const auditKey = settingsAuditPrefix + auditId;
        const snapshotKey = settingsAuditSnapshotPrefix + auditId;
        const audit: SettingsAuditRecord = {
          moderatorUsername: request.moderatorUsername,
          timestampMs: request.timestampMs,
          changedFields: changedTopLevelFields(currentConfig, nextConfig),
          beforeHash: sha256Hex(beforeConfig),
          afterHash: sha256Hex(afterConfig),
        };

        await this.store.set(configKey, JSON.stringify(nextConfig));
        await this.store.set(auditKey, JSON.stringify(audit), {
          expiresAtMs: request.timestampMs + SETTINGS_AUDIT_RECORD_TTL_MS,
        });
        await this.store.set(
          snapshotKey,
          JSON.stringify({
            auditKey,
            beforeConfig,
            afterConfig,
          } satisfies SettingsAuditSnapshotRecord)
        );
        await this.store.zAdd(settingsAuditSnapshotIndexKey, {
          member: snapshotKey,
          score: request.timestampMs,
        });

        return {
          status: 'saved',
          config: { ...effectiveCandidate, rules },
          audit,
        };
      }
    );

    if (result.status === 'saved') {
      try {
        await this.pruneOldSettingsSnapshots();
      } catch (error) {
        logError(
          'config.settings_audit_prune_failed',
          { revision: result.config.revision },
          error
        );
      }
    }

    return result;
  }

  async getSettingsAudit(
    limit = SETTINGS_AUDIT_SNAPSHOT_LIMIT
  ): Promise<SettingsAuditRecord[]> {
    const normalizedLimit = Math.min(
      SETTINGS_AUDIT_SNAPSHOT_LIMIT,
      Math.max(0, limit)
    );
    if (normalizedLimit === 0) {
      return [];
    }

    const snapshotKeys = await this.store.zRange(
      settingsAuditSnapshotIndexKey,
      0,
      normalizedLimit - 1,
      { reverse: true }
    );
    // Each audit record and its snapshot share an ID, including older records.
    const auditKeys = snapshotKeys
      .filter((key) => key.startsWith(settingsAuditSnapshotPrefix))
      .map(
        (key) => settingsAuditPrefix + key.slice(settingsAuditSnapshotPrefix.length)
      );
    if (auditKeys.length === 0) {
      return [];
    }

    const records = await this.store.mGet(auditKeys);
    return records
      .map(parseJson<SettingsAuditRecord>)
      .filter((record) => record !== null);
  }

  private async pruneOldSettingsSnapshots(): Promise<void> {
    const oldSnapshotKeys = await this.store.zRange(
      settingsAuditSnapshotIndexKey,
      0,
      -(SETTINGS_AUDIT_SNAPSHOT_LIMIT + 1)
    );
    if (oldSnapshotKeys.length === 0) {
      return;
    }

    await this.store.del(...oldSnapshotKeys);
    await this.store.zRem(settingsAuditSnapshotIndexKey, oldSnapshotKeys);
  }
}
