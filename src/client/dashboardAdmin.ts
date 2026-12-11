import { normalizeRuleTemplates } from '../core/config';
import {
  ACTION_LABELS,
  STRIKE_ACTIONS,
  type RuleConfig,
  type StrikeLedgerConfig,
  type StrikeAction,
} from '../core/domain';
import {
  create,
  formatDate,
  renderMetrics,
  renderToolbar,
  settingsSection,
} from './dashboardDom';
import { fetchJson, type DashboardUserLookup } from './dashboardRequests';
import {
  mergeImportedRules,
  nextAvailableRuleId,
  type ImportedRedditRule,
  type RuleImportMode,
} from './ruleImport';

type SettingsResponse = {
  subredditName: string;
  canManage: boolean;
  config: StrikeLedgerConfig;
};

type AdminConfig = Pick<
  StrikeLedgerConfig,
  'schemaVersion' | 'revision' | 'rules'
>;

type SettingsSaveResponse =
  | { status: 'saved'; config: StrikeLedgerConfig }
  | { status: 'conflict'; currentRevision: number }
  | {
      status: 'invalid';
      issues: Array<{ path: string; message: string }>;
    };

type RecalculateResponse = {
  userKey: string;
  activeTotal: number | null;
};

type SettingsAuditResponse = {
  records: Array<{
    moderatorUsername: string;
    timestampMs: number;
    changedFields: string[];
    beforeHash: string;
    afterHash: string;
  }>;
};

type CleanupResponse = {
  scanned: number;
  deleted: number;
  retentionDays: number;
  maxEntries: number;
};

type RedditRulesResponse = {
  subredditName: string;
  rules: ImportedRedditRule[];
};

type AdminView = {
  main: HTMLElement;
  isCurrent: () => boolean;
  openHistory: (lookup: DashboardUserLookup) => void;
};

type SaveAdminConfig = (
  config: AdminConfig,
  status: HTMLElement
) => Promise<void>;

const renderRulesTable = (config: StrikeLedgerConfig): HTMLElement => {
  const panel = create('div', 'panel');
  const table = create('table');
  const thead = create('thead');
  const headerRow = create('tr');
  for (const label of ['Rule ID', 'Label', 'Points', 'Enabled']) {
    headerRow.append(create('th', undefined, label));
  }
  thead.append(headerRow);

  const tbody = create('tbody');
  for (const rule of config.rules) {
    const points = STRIKE_ACTIONS.map(
      (action) =>
        `${ACTION_LABELS[action]}: ${
          rule.pointOverrides?.[action] ?? config.actionPoints[action]
        }`
    ).join(', ');
    const row = create('tr');
    row.append(
      create('td', undefined, rule.id),
      create('td', undefined, rule.label),
      create('td', undefined, points),
      create('td', undefined, rule.enabled ? 'Yes' : 'No')
    );
    tbody.append(row);
  }
  table.append(thead, tbody);
  panel.append(table);
  return panel;
};

const renderImportedRulesTable = (rules: ImportedRedditRule[]): HTMLElement => {
  const panel = create('div', 'panel');
  const table = create('table');
  const thead = create('thead');
  const headerRow = create('tr');
  for (const label of ['Imported ID', 'StrikeLedger label', 'Reddit rule']) {
    headerRow.append(create('th', undefined, label));
  }
  thead.append(headerRow);

  const tbody = create('tbody');
  for (const rule of rules) {
    const row = create('tr');
    row.append(
      create('td', undefined, rule.id),
      create('td', undefined, rule.label),
      create('td', undefined, rule.redditShortName)
    );
    tbody.append(row);
  }

  table.append(thead, tbody);
  panel.append(table);
  return panel;
};

const numberField = (
  labelText: string,
  name: string,
  value: number | undefined,
  options: {
    min: number;
    max: number;
    required?: boolean;
    placeholder?: string;
  }
): HTMLElement => {
  const label = create('label', 'field-label', labelText);
  const input = create('input', 'field-control') as HTMLInputElement;
  input.type = 'number';
  input.name = name;
  input.min = String(options.min);
  input.max = String(options.max);
  input.step = '1';
  input.required = options.required ?? false;
  input.value = value === undefined ? '' : String(value);
  if (options.placeholder) {
    input.placeholder = options.placeholder;
  }
  label.append(input);
  return label;
};

const textField = (
  labelText: string,
  name: string,
  value: string | undefined,
  options: { required?: boolean; pattern?: string; maxLength?: number } = {}
): HTMLElement => {
  const label = create('label', 'field-label', labelText);
  const input = create('input', 'field-control') as HTMLInputElement;
  input.type = 'text';
  input.name = name;
  input.value = value ?? '';
  input.required = options.required ?? false;
  if (options.pattern) {
    input.pattern = options.pattern;
  }
  if (options.maxLength) {
    input.maxLength = options.maxLength;
  }
  label.append(input);
  return label;
};

const textareaField = (
  labelText: string,
  name: string,
  value: string | undefined,
  required: boolean
): HTMLElement => {
  const label = create('label', 'field-label', labelText);
  const textarea = create(
    'textarea',
    'field-control template-editor'
  ) as HTMLTextAreaElement;
  textarea.name = name;
  textarea.rows = 4;
  textarea.maxLength = 2000;
  textarea.required = required;
  textarea.value = value ?? '';
  label.append(textarea);
  return label;
};

const toggleField = (
  labelText: string,
  name: string,
  checked: boolean
): HTMLElement => {
  const label = create('label', 'toggle-row');
  const input = create('input') as HTMLInputElement;
  input.type = 'checkbox';
  input.name = name;
  input.checked = checked;
  label.append(input, create('span', undefined, labelText));
  return label;
};

const ruleImportModeSelect = (): HTMLSelectElement => {
  const select = create('select', 'field-control') as HTMLSelectElement;
  const options: Array<[RuleImportMode, string]> = [
    ['add-missing', 'Add missing rules'],
    ['replace', 'Replace active rules'],
    ['sync-labels-order', 'Sync labels and order'],
  ];

  for (const [value, label] of options) {
    const option = create('option', undefined, label) as HTMLOptionElement;
    option.value = value;
    select.append(option);
  }

  return select;
};

const actionPointSummary = (config: StrikeLedgerConfig): string =>
  STRIKE_ACTIONS.map(
    (action) => `${ACTION_LABELS[action]}: ${config.actionPoints[action]}`
  ).join(', ');

const getRuleInput = (row: HTMLElement, field: string): HTMLInputElement => {
  const input = row.querySelector<HTMLInputElement>(
    `[data-rule-field="${field}"]`
  );
  if (!input) {
    throw new Error(`Missing rule field: ${field}.`);
  }

  return input;
};

const getRuleTextarea = (
  row: HTMLElement,
  field: string
): HTMLTextAreaElement => {
  const textarea = row.querySelector<HTMLTextAreaElement>(
    `[data-rule-field="${field}"]`
  );
  if (!textarea) {
    throw new Error(`Missing rule field: ${field}.`);
  }

  return textarea;
};

const updateRuleControls = (rulesList: HTMLElement) => {
  const rows = Array.from(
    rulesList.querySelectorAll<HTMLElement>('[data-rule-row]')
  );
  rows.forEach((row, index) => {
    row
      .querySelector<HTMLButtonElement>('.rule-move-up')
      ?.toggleAttribute('disabled', index === 0);
    row
      .querySelector<HTMLButtonElement>('.rule-move-down')
      ?.toggleAttribute('disabled', index === rows.length - 1);
    row
      .querySelector<HTMLButtonElement>('.rule-remove')
      ?.toggleAttribute(
        'disabled',
        rows.length <= 1 || row.dataset.originalRuleId !== undefined
      );
  });
};

const createRuleEditor = (
  rule: RuleConfig,
  config: StrikeLedgerConfig,
  rulesList: HTMLElement
): HTMLElement => {
  const item = create('article', 'rule-editor');
  item.dataset.ruleRow = 'true';
  const isSavedRule = config.rules.some(
    (savedRule) => savedRule.id === rule.id
  );
  if (isSavedRule) {
    item.dataset.originalRuleId = rule.id;
  }

  const header = create('div', 'rule-editor-header');
  header.append(create('h4', 'rule-title', rule.label || 'New rule'));
  const ruleActions = create('div', 'rule-actions');
  const moveUp = create('button', 'secondary-button rule-move-up', 'Up');
  moveUp.type = 'button';
  moveUp.addEventListener('click', () => {
    const previous = item.previousElementSibling;
    if (previous) {
      rulesList.insertBefore(item, previous);
      updateRuleControls(rulesList);
    }
  });
  const moveDown = create('button', 'secondary-button rule-move-down', 'Down');
  moveDown.type = 'button';
  moveDown.addEventListener('click', () => {
    const next = item.nextElementSibling;
    if (next) {
      rulesList.insertBefore(next, item);
      updateRuleControls(rulesList);
    }
  });
  ruleActions.append(moveUp, moveDown);
  const remove = create('button', 'secondary-button rule-remove', 'Remove');
  remove.type = 'button';
  remove.addEventListener('click', () => {
    item.remove();
    updateRuleControls(rulesList);
  });
  ruleActions.append(remove);
  header.append(ruleActions);

  const fields = create('div', 'settings-grid');
  const id = textField('Rule ID', '', rule.id, {
    required: true,
    pattern: '[a-z0-9-]+',
  });
  const idInput = id.querySelector('input');
  idInput?.setAttribute('data-rule-field', 'id');
  if (idInput && isSavedRule) {
    idInput.readOnly = true;
    idInput.title = 'Existing rule IDs cannot be changed.';
  }

  const label = textField('Label', '', rule.label, {
    required: true,
    maxLength: 120,
  });
  const labelInput = label.querySelector('input');
  labelInput?.setAttribute('data-rule-field', 'label');

  const enabled = toggleField('Enabled', '', rule.enabled);
  const enabledInput = enabled.querySelector('input');
  enabledInput?.setAttribute('data-rule-field', 'enabled');

  fields.append(id, label, enabled);

  const pointFields = create('div', 'settings-grid');
  for (const action of STRIKE_ACTIONS) {
    const field = numberField(
      `${ACTION_LABELS[action]} override`,
      '',
      rule.pointOverrides?.[action],
      {
        min: 0,
        max: 100,
        placeholder: `Default ${config.actionPoints[action]}`,
      }
    );
    field
      .querySelector('input')
      ?.setAttribute('data-rule-field', `point-${action}`);
    pointFields.append(field);
  }

  const templateFields = create('div', 'template-grid');
  const publicTemplate = textareaField(
    'Public comment template',
    '',
    rule.publicTemplate,
    false
  );
  publicTemplate
    .querySelector('textarea')
    ?.setAttribute('data-rule-field', 'publicTemplate');
  const internalTemplate = textareaField(
    'Native mod note template',
    '',
    rule.internalNoteTemplate,
    false
  );
  internalTemplate
    .querySelector('textarea')
    ?.setAttribute('data-rule-field', 'internalNoteTemplate');
  templateFields.append(publicTemplate, internalTemplate);

  item.append(
    header,
    fields,
    create('p', 'settings-subhead', 'Point overrides'),
    pointFields,
    create('p', 'settings-subhead', 'Rule templates'),
    templateFields
  );
  return item;
};

const collectRule = (row: HTMLElement): RuleConfig => {
  const pointOverrides: Partial<Record<StrikeAction, number>> = {};
  for (const action of STRIKE_ACTIONS) {
    const rawValue = getRuleInput(row, `point-${action}`).value.trim();
    if (rawValue) {
      pointOverrides[action] = Number(rawValue);
    }
  }

  const publicTemplate = getRuleTextarea(row, 'publicTemplate').value;
  const internalNoteTemplate = getRuleTextarea(
    row,
    'internalNoteTemplate'
  ).value;

  return normalizeRuleTemplates({
    id: getRuleInput(row, 'id').value.trim(),
    label: getRuleInput(row, 'label').value.trim(),
    enabled: getRuleInput(row, 'enabled').checked,
    publicTemplate,
    internalNoteTemplate,
    ...(Object.keys(pointOverrides).length > 0 ? { pointOverrides } : {}),
  });
};

const getCurrentRuleEditors = (rulesList: HTMLElement): RuleConfig[] =>
  Array.from(
    rulesList.querySelectorAll<HTMLElement>('[data-rule-row]'),
    collectRule
  );

const replaceRuleEditors = (
  rulesList: HTMLElement,
  rules: RuleConfig[],
  config: StrikeLedgerConfig
) => {
  rulesList.replaceChildren(
    ...rules.map((rule) => createRuleEditor(rule, config, rulesList))
  );
  updateRuleControls(rulesList);
};

const buildRuleImportSection = (
  rulesList: HTMLElement,
  config: StrikeLedgerConfig
): HTMLElement => {
  const preview = create('div', 'rule-import-preview');
  const importButton = create(
    'button',
    'secondary-button',
    'Import from Reddit rules'
  );
  importButton.type = 'button';
  importButton.addEventListener('click', async () => {
    importButton.disabled = true;
    preview.replaceChildren(create('div', 'notice', 'Loading Reddit rules.'));

    try {
      const response = await fetchJson<RedditRulesResponse>(
        '/api/settings/reddit-rules'
      );
      if (response.rules.length === 0) {
        preview.replaceChildren(
          create('div', 'empty', 'No Reddit rules found.')
        );
        return;
      }

      const modeLabel = create('label', 'field-label', 'Import mode');
      const modeSelect = ruleImportModeSelect();
      modeLabel.append(modeSelect);

      const apply = create('button', 'load-more', 'Apply import preview');
      apply.type = 'button';
      const status = create('div');
      apply.addEventListener('click', () => {
        const currentRules = getCurrentRuleEditors(rulesList);
        let nextRules: RuleConfig[];
        try {
          nextRules = mergeImportedRules(
            currentRules,
            response.rules,
            modeSelect.value as RuleImportMode
          );
        } catch (error) {
          status.replaceChildren(
            create(
              'div',
              'error',
              error instanceof Error
                ? error.message
                : 'Unable to apply Reddit rules.'
            )
          );
          return;
        }
        replaceRuleEditors(rulesList, nextRules, config);
        preview.replaceChildren(
          create(
            'div',
            'notice',
            `${response.rules.length} Reddit rule(s) applied to the form.`
          )
        );
      });

      const actions = create('div', 'modal-actions');
      actions.append(apply);
      preview.replaceChildren(
        renderImportedRulesTable(response.rules),
        modeLabel,
        actions,
        status
      );
    } catch (error) {
      preview.replaceChildren(
        create(
          'div',
          'error',
          error instanceof Error ? error.message : 'Unable to import rules.'
        )
      );
    } finally {
      importButton.disabled = false;
    }
  });

  return settingsSection(
    'Reddit rules import',
    'Imported rules are flattened to Rule 1, Rule 2, Rule 3 order.',
    importButton,
    preview
  );
};

const toAdminConfig = (config: StrikeLedgerConfig): AdminConfig => ({
  schemaVersion: config.schemaVersion,
  revision: config.revision,
  rules: config.rules,
});

const createSettingsStatus = () => {
  const status = create('div', 'rule-import-preview');
  status.setAttribute('role', 'status');
  return status;
};

const showSettingsStatus = (
  status: HTMLElement,
  kind: 'notice' | 'error',
  message: string
) => status.replaceChildren(create('div', kind, message));

const buildRulesJsonSection = (
  revision: number,
  config: AdminConfig,
  getCurrentConfig: () => AdminConfig,
  save: SaveAdminConfig
): HTMLElement => {
  const status = createSettingsStatus();
  const label = create('label', 'field-label', 'Rules JSON');
  const textarea = create(
    'textarea',
    'field-control config-json-editor'
  ) as HTMLTextAreaElement;
  textarea.rows = 12;
  textarea.maxLength = 100000;
  textarea.value = JSON.stringify(config, null, 2);
  label.append(textarea);

  const refresh = create('button', 'secondary-button', 'Refresh export');
  refresh.type = 'button';
  refresh.addEventListener('click', () => {
    textarea.value = JSON.stringify(getCurrentConfig(), null, 2);
    status.replaceChildren(create('div', 'notice', 'Rules JSON refreshed.'));
  });

  const importButton = create(
    'button',
    'secondary-button',
    'Save imported JSON'
  );
  importButton.type = 'button';
  importButton.addEventListener('click', () => {
    try {
      const parsed = JSON.parse(textarea.value) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Rules JSON must be an object.');
      }

      void save({ ...parsed, revision } as AdminConfig, status);
    } catch (error) {
      status.replaceChildren(
        create(
          'div',
          'error',
          error instanceof Error ? error.message : 'Invalid rules JSON.'
        )
      );
    }
  });

  const actions = create('div', 'modal-actions');
  actions.append(refresh, importButton);
  return settingsSection('Rules JSON', null, label, actions, status);
};

const collectAdminConfig = (
  form: HTMLFormElement,
  currentConfig: StrikeLedgerConfig
): AdminConfig => {
  const ruleRows = form.querySelectorAll<HTMLElement>('[data-rule-row]');

  return {
    schemaVersion: currentConfig.schemaVersion,
    revision: currentConfig.revision,
    rules: Array.from(ruleRows, collectRule),
  };
};

const buildSettingsForm = (
  config: StrikeLedgerConfig,
  save: SaveAdminConfig
): HTMLFormElement => {
  const form = create(
    'form',
    'settings-form settings-editor'
  ) as HTMLFormElement;
  const fields = create('fieldset', 'settings-editor-fields');
  const saveEditor = async (nextConfig: AdminConfig, status: HTMLElement) => {
    if (fields.disabled) {
      return;
    }
    fields.disabled = true;
    try {
      await save(nextConfig, status);
    } finally {
      fields.disabled = false;
    }
  };

  const rulesList = create('div', 'rule-editor-list');
  for (const rule of config.rules) {
    rulesList.append(createRuleEditor(rule, config, rulesList));
  }
  updateRuleControls(rulesList);

  const addRule = create('button', 'secondary-button', 'Add rule');
  addRule.type = 'button';
  addRule.addEventListener('click', () => {
    const usedIds = new Set(
      getCurrentRuleEditors(rulesList).map((rule) => rule.id)
    );
    rulesList.append(
      createRuleEditor(
        { id: nextAvailableRuleId(usedIds), label: '', enabled: true },
        config,
        rulesList
      )
    );
    updateRuleControls(rulesList);
  });
  const rulesJsonSection = buildRulesJsonSection(
    config.revision,
    toAdminConfig(config),
    () => collectAdminConfig(form, config),
    saveEditor
  );

  const actions = create('div', 'modal-actions');
  const saveButton = create('button', 'load-more', 'Save admin changes');
  const saveStatus = createSettingsStatus();
  saveButton.type = 'submit';
  actions.append(saveButton);

  fields.append(
    buildRuleImportSection(rulesList, config),
    settingsSection(
      'Rules',
      'Blank rule templates use the matching default template.',
      rulesList,
      addRule
    ),
    rulesJsonSection,
    actions,
    saveStatus
  );
  form.append(fields);

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void saveEditor(collectAdminConfig(form, config), saveStatus);
  });

  return form;
};

const renderMaintenance = (
  canManage: boolean,
  isCurrent: AdminView['isCurrent']
) => {
  const actions = create('div', 'modal-actions');
  const results: HTMLElement[] = [];
  if (canManage) {
    const cleanupStatus = createSettingsStatus();
    const cleanupButton = create('button', 'secondary-button', 'Run cleanup');
    cleanupButton.type = 'button';
    cleanupButton.addEventListener('click', () => {
      cleanupButton.disabled = true;
      void runLedgerCleanup(cleanupStatus, isCurrent).finally(() => {
        cleanupButton.disabled = false;
      });
    });
    actions.append(cleanupButton);
    results.push(cleanupStatus);
  }

  const auditStatus = createSettingsStatus();
  const auditButton = create('button', 'secondary-button', 'Load audit');
  auditButton.type = 'button';
  auditButton.addEventListener('click', () => {
    auditButton.disabled = true;
    void loadSettingsAudit(auditStatus, isCurrent).finally(() => {
      auditButton.disabled = false;
    });
  });
  actions.append(auditButton);
  return settingsSection('Maintenance', null, actions, ...results, auditStatus);
};

const renderSettings = (
  view: AdminView,
  response: SettingsResponse,
  notice?: string
) => {
  const { main, isCurrent, openHistory } = view;
  if (!isCurrent()) {
    return;
  }

  const children: HTMLElement[] = [
    renderToolbar('Admin', `r/${response.subredditName}`),
    renderMetrics([
      ['Revision', response.config.revision],
      [
        'Decay',
        `${response.config.decayAmount}/${response.config.decayIntervalDays}d`,
      ],
      ['User notices', response.config.userNoticesEnabled ? 'On' : 'Off'],
      ['Mod notes', response.config.nativeModNotesEnabled ? 'On' : 'Off'],
    ]),
    create('p', 'subtitle', actionPointSummary(response.config)),
  ];

  if (notice) {
    children.push(create('div', 'notice', notice));
  }

  const maintenance = renderMaintenance(response.canManage, isCurrent);
  if (response.canManage) {
    const recalcForm = create('form', 'settings-form') as HTMLFormElement;
    const lookupStatus = createSettingsStatus();
    const recalcLabel = create(
      'label',
      'field-label',
      'Username or id:t2_* key'
    );
    const recalcInput = create('input', 'field-control') as HTMLInputElement;
    recalcInput.type = 'text';
    recalcLabel.append(recalcInput);
    const recalcActions = create('div', 'modal-actions');
    const recalcButton = create('button', 'secondary-button', 'Recalculate');
    recalcButton.type = 'submit';
    const historyButton = create('button', 'secondary-button', 'History');
    historyButton.type = 'button';
    historyButton.addEventListener('click', () => {
      if (!isCurrent()) {
        return;
      }
      const lookup = parseUserLookup(recalcInput.value);
      if (lookup) {
        openHistory(lookup);
      } else {
        showSettingsStatus(lookupStatus, 'error', 'User is required.');
      }
    });
    recalcActions.append(recalcButton, historyButton);
    recalcForm.append(recalcLabel, recalcActions, lookupStatus);
    recalcForm.addEventListener('submit', (event) => {
      event.preventDefault();
      void recalculateUserTotal(recalcInput.value, lookupStatus, isCurrent);
    });

    children.push(
      settingsSection('User lookup', null, recalcForm),
      maintenance,
      buildSettingsForm(response.config, (config, status) =>
        saveSettings(view, response, config, status)
      )
    );
  } else {
    children.push(maintenance, renderRulesTable(response.config));
  }

  main.replaceChildren(...children);
};

export const loadDashboardAdmin = async (view: AdminView): Promise<void> => {
  const response = await fetchJson<SettingsResponse>('/api/settings');
  renderSettings(view, response);
};

const parseUserLookup = (rawValue: string): DashboardUserLookup | null => {
  const value = rawValue.trim();
  return value
    ? { keyField: value.startsWith('id:') ? 'userKey' : 'username', value }
    : null;
};

const recalculateUserTotal = async (
  rawValue: string,
  status: HTMLElement,
  isCurrent: AdminView['isCurrent']
) => {
  const lookup = parseUserLookup(rawValue);
  if (!lookup) {
    showSettingsStatus(status, 'error', 'User is required.');
    return;
  }

  if (!isCurrent()) {
    return;
  }

  try {
    const response = await fetch('/api/recalculate-user-total', {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ [lookup.keyField]: lookup.value }),
    });

    if (!response.ok) {
      throw new Error(`Recalculate failed with ${response.status}.`);
    }

    const result = (await response.json()) as RecalculateResponse;
    if (!isCurrent()) {
      return;
    }
    showSettingsStatus(
      status,
      'notice',
      result.activeTotal === null
        ? `Active total for ${result.userKey} is unavailable. Some ledger entries could not be read.`
        : `${result.userKey}: active total ${result.activeTotal}.`
    );
  } catch (error) {
    if (isCurrent()) {
      showSettingsStatus(
        status,
        'error',
        error instanceof Error ? error.message : 'Recalculate failed.'
      );
    }
  }
};

const renderSettingsAuditTable = (
  response: SettingsAuditResponse
): HTMLElement => {
  if (response.records.length === 0) {
    return create('div', 'empty', 'No settings audit records.');
  }

  const panel = create('div', 'panel');
  const table = create('table');
  const thead = create('thead');
  const headerRow = create('tr');
  for (const label of ['Date', 'Moderator', 'Fields', 'Before', 'After']) {
    headerRow.append(create('th', undefined, label));
  }
  thead.append(headerRow);

  const tbody = create('tbody');
  for (const record of response.records) {
    const row = create('tr');
    row.append(
      create('td', undefined, formatDate(record.timestampMs)),
      create('td', undefined, `u/${record.moderatorUsername}`),
      create('td', undefined, record.changedFields.join(', ') || 'none'),
      create('td', undefined, record.beforeHash.slice(0, 12)),
      create('td', undefined, record.afterHash.slice(0, 12))
    );
    tbody.append(row);
  }

  table.append(thead, tbody);
  panel.append(table);
  return panel;
};

const loadSettingsAudit = async (
  target: HTMLElement,
  isCurrent: AdminView['isCurrent']
) => {
  if (!isCurrent()) {
    return;
  }
  target.replaceChildren(create('div', 'notice', 'Loading settings audit.'));
  try {
    const response = await fetchJson<SettingsAuditResponse>(
      '/api/settings/audit'
    );
    if (isCurrent()) {
      target.replaceChildren(renderSettingsAuditTable(response));
    }
  } catch (error) {
    if (isCurrent()) {
      target.replaceChildren(
        create(
          'div',
          'error',
          error instanceof Error ? error.message : 'Audit load failed.'
        )
      );
    }
  }
};

const runLedgerCleanup = async (
  status: HTMLElement,
  isCurrent: AdminView['isCurrent']
) => {
  if (!isCurrent()) {
    return;
  }
  try {
    const response = await fetch('/api/cleanup-ledger', {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });

    if (!response.ok) {
      throw new Error(`Cleanup failed with ${response.status}.`);
    }

    const result = (await response.json()) as CleanupResponse;
    if (!isCurrent()) {
      return;
    }
    showSettingsStatus(
      status,
      'notice',
      `Cleanup scanned ${result.scanned}, deleted ${result.deleted}.`
    );
  } catch (error) {
    if (isCurrent()) {
      showSettingsStatus(
        status,
        'error',
        error instanceof Error ? error.message : 'Cleanup failed.'
      );
    }
  }
};

const saveSettings = async (
  view: AdminView,
  settings: SettingsResponse,
  config: AdminConfig,
  status: HTMLElement
) => {
  if (!view.isCurrent()) {
    return;
  }
  try {
    const response = await fetch('/api/settings', {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ revision: config.revision, config }),
    });
    const result = (await response.json()) as SettingsSaveResponse;
    if (!view.isCurrent()) {
      return;
    }

    if (!response.ok) {
      if (result.status === 'conflict') {
        throw new Error(
          `Settings changed. Current revision: ${result.currentRevision}.`
        );
      }

      if (result.status === 'invalid') {
        throw new Error(
          result.issues
            .map((issue) => `${issue.path}: ${issue.message}`)
            .join('; ')
        );
      }

      throw new Error(`Settings save failed with ${response.status}.`);
    }

    if (result.status !== 'saved') {
      throw new Error('Unexpected settings response.');
    }

    renderSettings(
      view,
      { ...settings, config: result.config },
      'Admin changes saved.'
    );
  } catch (error) {
    if (view.isCurrent()) {
      showSettingsStatus(
        status,
        'error',
        error instanceof Error ? error.message : 'Settings save failed.'
      );
    }
  }
};
