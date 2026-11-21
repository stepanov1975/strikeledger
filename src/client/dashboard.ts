import './dashboard.css';
import {
  addWebViewModeListener,
  getWebViewMode,
  requestExpandedMode,
} from '@devvit/client';
import { buildCompactEntryRow } from './compactEntryRows';
import { getUnnumberedRuleLabel } from '../core/config';
import {
  ACTION_LABELS,
  STRIKE_ACTIONS,
  type RuleConfig,
  type StrikeLedgerConfig,
  type StrikeAction,
} from '../core/domain';
import {
  DASHBOARD_ENTRYPOINT,
  EXPANDED_DASHBOARD_VIEWS,
  formatInlineRemovalSummary,
  getDashboardModeContent,
  resolveDashboardLaunch,
  shouldRefreshDashboardBootstrap,
  shouldKeepDashboardContext,
  type BootstrapResponse,
  type DashboardWebViewMode,
  type DashboardView,
} from './dashboardLaunch';

type ViewContext = {
  subredditName: string;
  userKey?: string;
  targetId?: string;
  targetKind?: 'post' | 'comment';
  authorName?: string;
};

type SideEffects = Record<string, string | Record<string, string>>;

type LedgerEntryRow = {
  entryId: string;
  username: string;
  targetPermalink: string;
  targetDeletedAtMs?: number;
  actionLabel: string;
  ruleLabel: string;
  originalPoints: number;
  activePoints: number;
  moderatorUsername: string;
  createdAtMs: number;
  status: string;
  enforcementInProgress?: boolean;
  canFinishReversalDelivery?: boolean;
  sideEffects: SideEffects;
  reversedAtMs?: number;
  reversedBy?: string;
  reversalReason?: string;
  reversalNote?: string;
};

type HistoryResponse = {
  context: ViewContext;
  activeTotal: number;
  canReverse: boolean;
  canAddReversalModNote: boolean;
  entries: LedgerEntryRow[];
  nextOffset: number | null;
};

type ProfileSummary = {
  activeTotal: number;
  originalPoints: number;
  decayedPoints: number;
  reversedEntries: number;
  removalsByRule: Record<string, number>;
  hasMoreEntries: boolean;
  summaryEntryLimit: number;
};

type InlineProfilePreviewResponse =
  | {
      status: 'available';
      subredditName: string;
      currentUsername?: string;
      moderatorUsername?: string;
      contextToken: string;
      context: ViewContext;
      summary: ProfileSummary;
    }
  | {
      status: 'history';
      subredditName: string;
      currentUsername?: string;
      moderatorUsername?: string;
      contextToken: string;
    }
  | {
      status: 'unavailable';
      subredditName: string;
      currentUsername?: string | null;
      moderatorUsername?: string;
    };

type ReverseResponse = {
  status: 'reversed' | 'already_reversed';
  activeTotal: number;
};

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
  activeTotal: number;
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

type ImportedRedditRule = {
  id: string;
  label: string;
  redditShortName: string;
  description: string;
  kind: string;
  violationReason: string;
  priority: number;
  enabled: true;
};

type RedditRulesResponse = {
  subredditName: string;
  rules: ImportedRedditRule[];
};

type SelfSummaryEntry = {
  createdAtMs: number;
  ruleLabel: string;
  activePoints: number;
};

type SelfSummaryResponse = {
  subredditName: string;
  username: string;
  activeTotal: number;
  entries: SelfSummaryEntry[];
};

type RuleImportMode = 'add-missing' | 'replace' | 'sync-labels-order';

const app = document.querySelector<HTMLDivElement>('#app');
if (!app) {
  throw new Error('Missing #app root.');
}

let bootstrap: BootstrapResponse | null = null;
let activeContextToken: string | null = null;
let activeUserLookup: { keyField: 'userKey' | 'username'; value: string } | null =
  null;
let activeView: DashboardView = 'settings';
let main: HTMLElement | null = null;
let historyEntries: LedgerEntryRow[] = [];
let historyNextOffset: number | null = null;
let historyContext: ViewContext | null = null;
let historyActiveTotal = 0;
let historyCanReverse = false;
let historyCanAddReversalModNote = false;
let historyNotice: string | null = null;
let settingsNotice: string | null = null;
let currentWebViewMode: DashboardWebViewMode | null = null;
let renderGeneration = 0;
let expandedViewGeneration = 0;
let bootstrapGeneration = 0;
let bootstrapLoad: Promise<void> | null = null;

const create = <K extends keyof HTMLElementTagNameMap>(
  tagName: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] => {
  const element = document.createElement(tagName);
  if (className) {
    element.className = className;
  }
  if (text !== undefined) {
    element.textContent = text;
  }
  return element;
};

const fetchJson = async <T>(url: string): Promise<T> => {
  const response = await fetch(url, {
    headers: { Accept: 'application/json' },
  });

  if (!response.ok) {
    throw new Error(`Request failed with ${response.status}.`);
  }

  return response.json() as Promise<T>;
};

const formatDate = (value: number): string =>
  new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(value));

const formatCompactDate = (value: number): string =>
  new Intl.DateTimeFormat(undefined, {
    dateStyle: 'short',
  }).format(new Date(value));

const formatTargetUser = (context: ViewContext): string =>
  context.authorName
    ? `u/${context.authorName}`
    : context.userKey ?? `${context.targetKind ?? 'target'} ${context.targetId ?? ''}`.trim();

const appendContextTokenParam = (params: URLSearchParams): boolean => {
  if (activeContextToken) {
    params.set('contextToken', activeContextToken);
    return true;
  }

  if (activeUserLookup) {
    params.set(activeUserLookup.keyField, activeUserLookup.value);
    return true;
  }

  return false;
};

const renderFrame = () => {
  if (!bootstrap) {
    return;
  }

  const shell = create('div', 'shell');
  const topbar = create('header', 'topbar');
  const brand = create('div', 'brand');
  const actorLabel =
    bootstrap.moderatorUsername ??
    (bootstrap.currentUsername
      ? `u/${bootstrap.currentUsername}`
      : 'not signed in');
  brand.append(
    create('h1', 'brand-title', 'StrikeLedger'),
    create('p', 'brand-meta', `r/${bootstrap.subredditName} · ${actorLabel}`)
  );

  topbar.append(brand);
  if (bootstrap.view !== 'limited') {
    const tabs = create('div', 'tabs');
    for (const view of EXPANDED_DASHBOARD_VIEWS) {
      const button = create('button', 'tab', dashboardViewLabel(view));
      button.type = 'button';
      button.setAttribute('role', 'tab');
      button.setAttribute('aria-selected', String(view === activeView));
      button.addEventListener('click', () => {
        void setActiveView(view);
      });
      tabs.append(button);
    }
    topbar.append(tabs);
  }

  main = create('main', 'content');
  shell.append(topbar, main);
  app.replaceChildren(shell);
};

const titleCase = (value: string): string =>
  value.slice(0, 1).toUpperCase() + value.slice(1);

const dashboardViewLabel = (view: DashboardView): string =>
  view === 'settings' ? 'Admin' : titleCase(view);

const setActiveView = async (view: DashboardView) => {
  if (!shouldKeepDashboardContext(view)) {
    activeContextToken = null;
    activeUserLookup = null;
  }
  const request = activateExpandedView(view);
  renderFrame();
  await loadActiveView(request);
};

const showError = (message: string) => {
  main?.replaceChildren(create('div', 'error', message));
};

const renderToolbar = (
  title: string,
  subtitle: string,
  action?: HTMLElement
): HTMLElement => {
  const toolbar = create('div', 'toolbar');
  const heading = create('div');
  heading.append(
    create('h2', 'title', title),
    create('p', 'subtitle', subtitle)
  );
  toolbar.append(heading);
  if (action) {
    toolbar.append(action);
  }
  return toolbar;
};

const metric = (label: string, value: string | number): HTMLElement => {
  const item = create('div', 'metric');
  item.append(
    create('div', 'metric-label', label),
    create('div', 'metric-value', String(value))
  );
  return item;
};

const renderMetrics = (
  items: Array<[string, string | number]>
): HTMLElement => {
  const metrics = create('section', 'metrics');
  for (const [label, value] of items) {
    metrics.append(metric(label, value));
  }
  return metrics;
};

const sideEffectSummary = (sideEffects: SideEffects): string => {
  const notable: string[] = [];

  for (const [name, value] of Object.entries(sideEffects)) {
    if (typeof value === 'string') {
      if (value !== 'skipped' && value !== 'succeeded') {
        notable.push(`${name}: ${value}`);
      }
      continue;
    }

    for (const [option, status] of Object.entries(value)) {
      if (status !== 'skipped' && status !== 'succeeded') {
        notable.push(`${name}.${option}: ${status}`);
      }
    }
  }

  return notable.length > 0 ? notable.join(', ') : 'OK';
};

const formatReversalSummary = (entry: LedgerEntryRow): string | null => {
  if (entry.enforcementInProgress) {
    return 'Enforcement in progress. Reopen History to refresh.';
  }
  if (entry.status !== 'reversed') {
    return null;
  }

  const parts = [
    entry.reversalReason ? `Reason: ${entry.reversalReason}` : null,
    entry.reversalNote ? `Note: ${entry.reversalNote}` : null,
    entry.reversedBy ? `By: u/${entry.reversedBy}` : null,
  ].filter((part): part is string => part !== null);

  return parts.length > 0 ? parts.join(' · ') : null;
};

type EntryTableOptions = {
  onReverse?: (entry: LedgerEntryRow) => void;
};

const renderCompactEntryList = (
  entries: LedgerEntryRow[],
  options: EntryTableOptions
): HTMLElement => {
  const list = create('div', 'compact-entry-list');

  for (const entry of entries) {
    const compactEntry = buildCompactEntryRow({
      createdAtMs: entry.createdAtMs,
      ruleLabel: entry.ruleLabel,
      actionLabel: entry.actionLabel,
      activePoints: entry.activePoints,
      originalPoints: entry.originalPoints,
      status: entry.status,
      targetPermalink: entry.targetPermalink,
      ...(entry.targetDeletedAtMs !== undefined
        ? { targetDeletedAtMs: entry.targetDeletedAtMs }
        : {}),
      moderatorUsername: entry.moderatorUsername,
      sideEffectSummary: sideEffectSummary(entry.sideEffects),
    });

    const card = create('article', 'compact-entry-card');
    const header = create('div', 'compact-entry-header');
    header.append(
      create(
        'div',
        'compact-entry-date',
        formatCompactDate(compactEntry.createdAtMs)
      ),
      create('div', 'compact-entry-points', compactEntry.pointsLabel)
    );

    const targetElement = compactEntry.targetDeleted
      ? create('span', 'muted', 'Deleted target')
      : create('a', 'link', 'Open target');
    if (targetElement instanceof HTMLAnchorElement) {
      targetElement.href = compactEntry.targetPermalink;
      targetElement.target = '_blank';
      targetElement.rel = 'noreferrer';
    }

    const details = create('div', 'compact-entry-details');
    details.append(
      targetElement,
      create('span', undefined, compactEntry.moderatorLabel),
      create('span', undefined, compactEntry.sideEffectSummary)
    );

    card.append(
      header,
      create('div', 'compact-entry-rule', compactEntry.ruleLabel),
      create('div', 'compact-entry-meta', compactEntry.meta),
      details
    );

    const reversalSummary = formatReversalSummary(entry);
    if (reversalSummary) {
      card.append(create('div', 'compact-entry-note', reversalSummary));
    }

    if (
      options.onReverse &&
      (entry.status !== 'reversed' || entry.canFinishReversalDelivery) &&
      !entry.enforcementInProgress
    ) {
      const actions = create('div', 'compact-entry-actions');
      const reverseButton = create(
        'button',
        'secondary-button',
        entry.canFinishReversalDelivery ? 'Finish reversal' : 'Reverse'
      );
      reverseButton.type = 'button';
      reverseButton.addEventListener('click', () => {
        options.onReverse?.(entry);
      });
      actions.append(reverseButton);
      card.append(actions);
    }

    list.append(card);
  }

  return list;
};

const renderEntryTable = (
  entries: LedgerEntryRow[],
  options: EntryTableOptions = {}
): HTMLElement => {
  const wrapper = create('div', 'entry-list');
  const panel = create('div', 'panel');
  const table = create('table');
  const thead = create('thead');
  const headerRow = create('tr');
  const headers = [
    'Date',
    'Rule',
    'Action',
    'Points',
    'Status',
    'Target',
    'Moderator',
    'Side effects',
  ];
  if (options.onReverse) {
    headers.push('Actions');
  }
  for (const label of headers) {
    headerRow.append(create('th', undefined, label));
  }
  thead.append(headerRow);

  const tbody = create('tbody');
  for (const entry of entries) {
    const row = create('tr');
    row.append(
      create('td', undefined, formatDate(entry.createdAtMs)),
      create('td', undefined, entry.ruleLabel),
      create('td', undefined, entry.actionLabel),
      create('td', undefined, `${entry.activePoints}/${entry.originalPoints}`)
    );

    const statusCell = create('td');
    statusCell.append(
      create('span', `status ${entry.status}`, titleCase(entry.status))
    );
    const reversalSummary = formatReversalSummary(entry);
    if (reversalSummary) {
      statusCell.append(create('div', 'cell-note', reversalSummary));
    }
    row.append(statusCell);

    const targetCell = create('td');
    if (entry.targetDeletedAtMs !== undefined) {
      targetCell.append(create('span', 'muted', 'Deleted target'));
    } else {
      const targetLink = create('a', 'link', 'Open');
      targetLink.href = entry.targetPermalink;
      targetLink.target = '_blank';
      targetLink.rel = 'noreferrer';
      targetCell.append(targetLink);
    }

    row.append(
      targetCell,
      create('td', undefined, entry.moderatorUsername),
      create('td', undefined, sideEffectSummary(entry.sideEffects))
    );

    if (options.onReverse) {
      const actionCell = create('td');
      const actions = create('div', 'table-actions');
      if (
        (entry.status !== 'reversed' || entry.canFinishReversalDelivery) &&
        !entry.enforcementInProgress
      ) {
        const reverseButton = create(
          'button',
          'secondary-button',
          entry.canFinishReversalDelivery ? 'Finish reversal' : 'Reverse'
        );
        reverseButton.type = 'button';
        reverseButton.addEventListener('click', () => {
          options.onReverse?.(entry);
        });
        actions.append(reverseButton);
      }
      actionCell.append(actions);
      row.append(actionCell);
    }

    tbody.append(row);
  }

  table.append(thead, tbody);
  panel.append(table);
  wrapper.append(panel, renderCompactEntryList(entries, options));
  return wrapper;
};

const renderHistory = () => {
  if (!main || !historyContext) {
    return;
  }

  const children: HTMLElement[] = [
    renderToolbar('History', formatTargetUser(historyContext)),
    renderMetrics([['Active total', historyActiveTotal]]),
  ];

  if (historyNotice) {
    children.push(create('div', 'notice', historyNotice));
  }

  if (historyEntries.length === 0) {
    children.push(create('div', 'empty', 'No ledger entries.'));
  } else {
    children.push(
      renderEntryTable(historyEntries, {
        ...(historyCanReverse ? { onReverse: reverseEntry } : {}),
      })
    );
  }

  if (historyNextOffset !== null) {
    const loadMore = create('button', 'load-more', 'Load more');
    loadMore.type = 'button';
    const offset = historyNextOffset;
    const pageError = create('div', 'error');
    pageError.hidden = true;
    pageError.setAttribute('role', 'alert');
    loadMore.addEventListener('click', async () => {
      const request = captureExpandedViewRequest();
      loadMore.disabled = true;
      pageError.hidden = true;
      try {
        await loadHistory(offset, request);
      } catch (error) {
        if (isCurrentExpandedViewRequest(request) && loadMore.isConnected) {
          pageError.textContent =
            error instanceof Error
              ? error.message
              : 'Could not load more history.';
          pageError.hidden = false;
        }
      } finally {
        loadMore.disabled = false;
      }
    });
    children.push(loadMore, pageError);
  }

  main.replaceChildren(...children);
};

const renderContextRequired = (
  view: Extract<DashboardView, 'history' | 'profile'>
) => {
  if (!main) {
    return;
  }

  main.replaceChildren(
    renderToolbar(titleCase(view), 'No selected author'),
    create('div', 'empty', 'Open this view from a post or comment menu item.')
  );
};

const renderSelfHistory = (entries: SelfSummaryEntry[]): HTMLElement => {
  if (entries.length === 0) {
    return create('div', 'empty', 'No history.');
  }

  const list = create('div', 'limited-history');
  for (const entry of entries) {
    const row = create('div', 'limited-history-row');
    row.append(
      create(
        'div',
        'limited-history-date',
        formatCompactDate(entry.createdAtMs)
      ),
      create('div', 'limited-history-rule', entry.ruleLabel),
      create('div', 'limited-history-points', String(entry.activePoints))
    );
    list.append(row);
  }
  return list;
};

const renderLimitedAccess = (summary: SelfSummaryResponse | null) => {
  if (!main || !bootstrap) {
    return;
  }

  const username =
    summary?.username ??
    bootstrap.currentUsername ??
    bootstrap.moderatorUsername ??
    null;
  main.replaceChildren(
    renderToolbar(
      username ? `u/${username}` : 'Limited access',
      `r/${summary?.subredditName ?? bootstrap.subredditName}`
    ),
    renderMetrics([['Total points', summary?.activeTotal ?? 0]]),
    settingsSection(
      'History',
      'Only your own compact StrikeLedger history is shown.',
      renderSelfHistory(summary?.entries ?? [])
    )
  );
};

const loadLimitedAccess = async (request: ExpandedViewRequest) => {
  const response = await fetchJson<SelfSummaryResponse>('/api/self-summary');
  if (isCurrentExpandedViewRequest(request)) {
    renderLimitedAccess(response);
  }
};

const loadHistory = async (offset: number, request: ExpandedViewRequest) => {
  const params = new URLSearchParams({
    offset: String(offset),
  });
  if (!appendContextTokenParam(params)) {
    if (isCurrentExpandedViewRequest(request)) {
      renderContextRequired('history');
    }
    return;
  }

  const entriesAtStart = historyEntries;
  const response = await fetchJson<HistoryResponse>(`/api/history?${params}`);

  if (
    !isCurrentExpandedViewRequest(request) ||
    (offset > 0 &&
      (historyNextOffset !== offset || historyEntries !== entriesAtStart))
  ) {
    return;
  }

  if (offset === 0) {
    historyEntries = [];
  }

  historyContext = response.context;
  historyActiveTotal = response.activeTotal;
  historyCanReverse = response.canReverse;
  historyCanAddReversalModNote = response.canAddReversalModNote;
  historyEntries = [...historyEntries, ...response.entries];
  historyNextOffset = response.nextOffset;
  renderHistory();
};

type ReverseDialogResult = {
  reversalReason: string;
  reversalNote?: string;
  addNativeModNote: boolean;
};

const showReverseDialog = (
  entry: LedgerEntryRow,
  canAddNativeModNote: boolean
): Promise<ReverseDialogResult | null> =>
  new Promise((resolve) => {
    const dialog = create('dialog', 'modal');
    const form = create('form', 'modal-form') as HTMLFormElement;
    form.method = 'dialog';

    const title = create('h2', 'title', 'Reverse strike');
    const subtitle = create(
      'p',
      'subtitle',
      `${entry.actionLabel} · ${entry.ruleLabel}`
    );
    const reasonLabel = create('label', 'field-label', 'Reason');
    const reason = create('textarea', 'field-control') as HTMLTextAreaElement;
    reason.required = true;
    reason.rows = 4;
    const noteLabel = create('label', 'field-label', 'Internal note');
    const note = create('textarea', 'field-control') as HTMLTextAreaElement;
    note.rows = 3;
    const nativeModNoteLabel = create(
      'label',
      'checkbox-label',
      'Add native mod note'
    );
    const nativeModNote = create('input') as HTMLInputElement;
    nativeModNote.type = 'checkbox';
    nativeModNote.checked = true;

    reasonLabel.append(reason);
    noteLabel.append(note);
    nativeModNoteLabel.prepend(nativeModNote);

    const actions = create('div', 'modal-actions');
    const cancel = create('button', 'secondary-button', 'Cancel');
    cancel.type = 'button';
    const submit = create('button', 'danger-button', 'Reverse');
    submit.type = 'submit';
    actions.append(cancel, submit);

    form.append(
      title,
      subtitle,
      reasonLabel,
      noteLabel,
      ...(canAddNativeModNote ? [nativeModNoteLabel] : []),
      actions
    );
    dialog.append(form);
    document.body.append(dialog);

    const cleanup = (value: ReverseDialogResult | null) => {
      dialog.close();
      dialog.remove();
      resolve(value);
    };

    cancel.addEventListener('click', () => cleanup(null));
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const reversalReason = reason.value.trim();
      const reversalNote = note.value.trim();
      if (!reversalReason) {
        reason.reportValidity();
        return;
      }

      cleanup({
        reversalReason,
        ...(reversalNote ? { reversalNote } : {}),
        addNativeModNote: canAddNativeModNote && nativeModNote.checked,
      });
    });
    dialog.addEventListener('cancel', () => cleanup(null));

    if (typeof dialog.showModal === 'function') {
      dialog.showModal();
    } else {
      dialog.setAttribute('open', '');
    }
  });

const reverseEntry = async (entry: LedgerEntryRow) => {
  const request = captureExpandedViewRequest();
  const reversal = entry.canFinishReversalDelivery
    ? {}
    : await showReverseDialog(entry, historyCanAddReversalModNote);
  if (!reversal || !isCurrentExpandedViewRequest(request)) {
    return;
  }

  try {
    const response = await fetch('/api/reverse', {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        entryId: entry.entryId,
        ...(activeContextToken ? { contextToken: activeContextToken } : {}),
        ...reversal,
      }),
    });

    if (response.status === 409) {
      throw new Error('Enforcement is still in progress. Try again shortly.');
    }
    if (!response.ok) {
      throw new Error(`Reversal failed with ${response.status}.`);
    }

    const result = (await response.json()) as ReverseResponse;
    if (!isCurrentExpandedViewRequest(request)) {
      return;
    }
    historyNotice =
      result.status === 'already_reversed'
        ? 'Strike was already reversed.'
        : entry.canFinishReversalDelivery
          ? 'Reversal delivery processed. See History for the outcome.'
          : `Strike reversed. Active total: ${result.activeTotal}.`;
    await loadHistory(0, request);
  } catch (error) {
    if (isCurrentExpandedViewRequest(request)) {
      showError(error instanceof Error ? error.message : 'Reversal failed.');
    }
  }
};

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

const settingsSection = (
  title: string,
  subtitle: string | null,
  ...children: HTMLElement[]
): HTMLElement => {
  const section = create('section', 'settings-section');
  section.append(create('h3', 'section-title', title));
  if (subtitle) {
    section.append(create('p', 'subtitle', subtitle));
  }
  section.append(...children);
  return section;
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
  const isSavedRule = config.rules.some((savedRule) => savedRule.id === rule.id);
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

  return {
    id: getRuleInput(row, 'id').value.trim(),
    label: getRuleInput(row, 'label').value.trim(),
    enabled: getRuleInput(row, 'enabled').checked,
    ...(publicTemplate.trim() ? { publicTemplate } : {}),
    ...(internalNoteTemplate.trim() ? { internalNoteTemplate } : {}),
    ...(Object.keys(pointOverrides).length > 0 ? { pointOverrides } : {}),
  };
};

const normalizeRuleMatchValue = (value: string): string =>
  getUnnumberedRuleLabel(value).replace(/\s+/g, ' ').toLowerCase();

const importedRuleToConfig = (rule: ImportedRedditRule): RuleConfig => ({
  id: rule.id,
  label: rule.label,
  enabled: true,
});

const getCurrentRuleEditors = (rulesList: HTMLElement): RuleConfig[] =>
  Array.from(
    rulesList.querySelectorAll<HTMLElement>('[data-rule-row]'),
    collectRule
  );

const buildUsedRuleIds = (rules: RuleConfig[]): Set<string> =>
  new Set(rules.map((rule) => rule.id));

const nextAvailableRuleId = (usedIds: Set<string>): string => {
  let index = 1;
  while (usedIds.has(`rule-${index}`)) {
    index += 1;
  }

  const id = `rule-${index}`;
  usedIds.add(id);
  return id;
};

const withAvailableRuleId = (
  rule: RuleConfig,
  usedIds: Set<string>
): RuleConfig => {
  if (!usedIds.has(rule.id)) {
    usedIds.add(rule.id);
    return rule;
  }

  return {
    ...rule,
    id: nextAvailableRuleId(usedIds),
  };
};

const mergeImportedRules = (
  currentRules: RuleConfig[],
  importedRules: ImportedRedditRule[],
  mode: RuleImportMode
): RuleConfig[] => {
  const usedIds = buildUsedRuleIds(currentRules);
  const incoming = importedRules.map((rule) => {
    const name = normalizeRuleMatchValue(rule.redditShortName);
    // Older imports could strip digits that were part of the actual rule name.
    const legacyName = rule.redditShortName
      .trim()
      .replace(/^(?:rule\s*)?\d+(?!\.\d)\s*[-:.)]?\s*/i, '')
      .trim()
      .replace(/\s+/g, ' ')
      .toLowerCase();
    const exact = currentRules.filter(
      (existing) => normalizeRuleMatchValue(existing.label) === name
    );
    return { rule, name, legacyName, exact };
  });
  const exactMatches = new Set(incoming.flatMap(({ exact }) => exact));
  const importedNames = new Set<string>();
  const matched = new Set<RuleConfig>();
  const merged = incoming.flatMap(({ rule, name, legacyName, exact }) => {
    const legacy =
      exact.length === 0 && legacyName !== name
        ? currentRules.filter(
            (existing) =>
              legacyName
                ? /^rule\s+\d+\s+-\s+/i.test(existing.label.trim()) &&
                  normalizeRuleMatchValue(existing.label) === legacyName
                : /^rule\s+\d+$/i.test(existing.label.trim())
          )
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
      return mode === 'sync-labels-order'
        ? []
        : [withAvailableRuleId(importedRuleToConfig(rule), usedIds)];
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
              error instanceof Error ? error.message : 'Unable to apply Reddit rules.'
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

const buildRulesJsonSection = (
  revision: number,
  config: AdminConfig,
  getCurrentConfig: () => AdminConfig
): HTMLElement => {
  const status = create('div', 'rule-import-preview');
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

      const importedRevision = (parsed as { revision?: unknown }).revision;
      void saveSettings(
        typeof importedRevision === 'number' &&
          Number.isInteger(importedRevision)
          ? importedRevision
          : revision,
        parsed as AdminConfig
      );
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

const buildSettingsForm = (response: SettingsResponse): HTMLFormElement => {
  const form = create(
    'form',
    'settings-form settings-editor'
  ) as HTMLFormElement;
  const { config } = response;

  const rulesList = create('div', 'rule-editor-list');
  for (const rule of config.rules) {
    rulesList.append(createRuleEditor(rule, config, rulesList));
  }
  updateRuleControls(rulesList);

  const addRule = create('button', 'secondary-button', 'Add rule');
  addRule.type = 'button';
  addRule.addEventListener('click', () => {
    const usedIds = buildUsedRuleIds(getCurrentRuleEditors(rulesList));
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
    () => collectAdminConfig(form, config)
  );

  const actions = create('div', 'modal-actions');
  const save = create('button', 'load-more', 'Save admin changes');
  save.type = 'submit';
  actions.append(save);

  form.append(
    buildRuleImportSection(rulesList, config),
    settingsSection(
      'Rules',
      'Blank rule templates use the matching default template.',
      rulesList,
      addRule
    ),
    rulesJsonSection,
    actions
  );

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void saveSettings(config.revision, collectAdminConfig(form, config));
  });

  return form;
};

const renderSettings = (response: SettingsResponse) => {
  if (!main) {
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

  if (settingsNotice) {
    children.push(create('div', 'notice', settingsNotice));
  }

  if (response.canManage) {
    const recalcForm = create('form', 'settings-form') as HTMLFormElement;
    const recalcLabel = create('label', 'field-label', 'Username or id:t2_* key');
    const recalcInput = create('input', 'field-control') as HTMLInputElement;
    recalcInput.type = 'text';
    recalcLabel.append(recalcInput);
    const recalcActions = create('div', 'modal-actions');
    const recalcButton = create('button', 'secondary-button', 'Recalculate');
    recalcButton.type = 'submit';
    const historyButton = create('button', 'secondary-button', 'History');
    historyButton.type = 'button';
    historyButton.addEventListener('click', () => {
      void openUserLookupView('history', recalcInput.value);
    });
    recalcActions.append(recalcButton, historyButton);
    recalcForm.append(recalcLabel, recalcActions);
    recalcForm.addEventListener('submit', (event) => {
      event.preventDefault();
      void recalculateUserTotal(recalcInput.value);
    });

    const maintenanceStatus = create('div', 'rule-import-preview');
    const maintenanceActions = create('div', 'modal-actions');
    const cleanupButton = create('button', 'secondary-button', 'Run cleanup');
    cleanupButton.type = 'button';
    cleanupButton.addEventListener('click', () => {
      cleanupButton.disabled = true;
      void runLedgerCleanup().finally(() => {
        cleanupButton.disabled = false;
      });
    });
    const auditButton = create('button', 'secondary-button', 'Load audit');
    auditButton.type = 'button';
    auditButton.addEventListener('click', () => {
      void loadSettingsAudit(maintenanceStatus);
    });
    maintenanceActions.append(cleanupButton, auditButton);

    children.push(
      settingsSection('User lookup', null, recalcForm),
      settingsSection('Maintenance', null, maintenanceActions, maintenanceStatus),
      buildSettingsForm(response)
    );
  } else {
    children.push(renderRulesTable(response.config));
  }

  main.replaceChildren(...children);
};

const loadSettings = async (request: ExpandedViewRequest) => {
  const response = await fetchJson<SettingsResponse>('/api/settings');
  if (isCurrentExpandedViewRequest(request)) {
    renderSettings(response);
  }
};

const getLookupPayloadField = (value: string): 'userKey' | 'username' =>
  value.startsWith('id:') ? 'userKey' : 'username';

const openUserLookupView = async (
  view: Extract<DashboardView, 'history'>,
  rawValue: string
) => {
  const value = rawValue.trim();
  if (!value) {
    showError('User is required.');
    return;
  }

  activeContextToken = null;
  activeUserLookup = { keyField: getLookupPayloadField(value), value };
  const request = activateExpandedView(view);
  renderFrame();
  await loadActiveView(request);
};

const recalculateUserTotal = async (rawValue: string) => {
  const value = rawValue.trim();
  if (!value) {
    showError('User is required.');
    return;
  }

  const request = captureExpandedViewRequest();
  if (!isCurrentExpandedViewRequest(request)) {
    return;
  }

  try {
    const keyField = getLookupPayloadField(value);
    const response = await fetch('/api/recalculate-user-total', {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ [keyField]: value }),
    });

    if (!response.ok) {
      throw new Error(`Recalculate failed with ${response.status}.`);
    }

    const result = (await response.json()) as RecalculateResponse;
    if (!isCurrentExpandedViewRequest(request)) {
      return;
    }
    settingsNotice = `${result.userKey}: active total ${result.activeTotal}.`;
    await loadSettings(request);
  } catch (error) {
    if (isCurrentExpandedViewRequest(request)) {
      showError(error instanceof Error ? error.message : 'Recalculate failed.');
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

const loadSettingsAudit = async (target: HTMLElement) => {
  const request = captureExpandedViewRequest();
  if (!isCurrentExpandedViewRequest(request)) {
    return;
  }
  target.replaceChildren(create('div', 'notice', 'Loading settings audit.'));
  try {
    const response = await fetchJson<SettingsAuditResponse>('/api/settings/audit');
    if (isCurrentExpandedViewRequest(request)) {
      target.replaceChildren(renderSettingsAuditTable(response));
    }
  } catch (error) {
    if (isCurrentExpandedViewRequest(request)) {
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

const runLedgerCleanup = async () => {
  const request = captureExpandedViewRequest();
  if (!isCurrentExpandedViewRequest(request)) {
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
    if (!isCurrentExpandedViewRequest(request)) {
      return;
    }
    settingsNotice = `Cleanup scanned ${result.scanned}, deleted ${result.deleted}.`;
    await loadSettings(request);
  } catch (error) {
    if (isCurrentExpandedViewRequest(request)) {
      showError(error instanceof Error ? error.message : 'Cleanup failed.');
    }
  }
};

const saveSettings = async (revision: number, config: AdminConfig) => {
  const request = captureExpandedViewRequest();
  if (!isCurrentExpandedViewRequest(request)) {
    return;
  }
  try {
    const response = await fetch('/api/settings', {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ revision, config }),
    });
    const result = (await response.json()) as SettingsSaveResponse;
    if (!isCurrentExpandedViewRequest(request)) {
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

    settingsNotice = 'Admin changes saved.';
    renderSettings({
      subredditName: bootstrap?.subredditName ?? '',
      canManage: true,
      config: result.config,
    });
  } catch (error) {
    if (isCurrentExpandedViewRequest(request)) {
      showError(error instanceof Error ? error.message : 'Settings save failed.');
    }
  }
};

const loadActiveView = async (request: ExpandedViewRequest) => {
  try {
    if (request.view === 'limited') {
      await loadLimitedAccess(request);
    } else if (request.view === 'history') {
      await loadHistory(0, request);
    } else {
      await loadSettings(request);
    }
  } catch (error) {
    if (isCurrentExpandedViewRequest(request)) {
      showError(error instanceof Error ? error.message : 'Request failed.');
    }
  }
};

const openExpandedDashboard = async (
  event: MouseEvent,
  status: HTMLElement
) => {
  status.textContent = '';
  try {
    await requestExpandedMode(event, DASHBOARD_ENTRYPOINT);
  } catch (error) {
    status.textContent =
      error instanceof Error
        ? error.message
        : 'Unable to open StrikeLedger.';
  }
};

const renderInlineLauncher = (
  buttonLabel = 'Open StrikeLedger',
  description = 'Open the moderation dashboard in expanded mode.'
) => {
  const shell = create('div', 'launcher-shell');
  const copy = create('div', 'launcher-copy');
  copy.append(
    create('h1', 'launcher-title', 'StrikeLedger'),
    create('p', 'launcher-text', description)
  );

  const actions = create('div', 'launcher-actions');
  const button = create('button', 'launch-button', buttonLabel);
  button.type = 'button';
  const status = create('p', 'launcher-status');
  button.addEventListener('click', (event) => {
    void openExpandedDashboard(event, status);
  });
  actions.append(button, status);

  shell.append(copy, actions);
  app.replaceChildren(shell);
};

const renderInlineProfilePreview = (preview: Extract<
  InlineProfilePreviewResponse,
  { status: 'available' }
>) => {
  const shell = create('div', 'launcher-shell');
  const copy = create('div', 'launcher-copy');
  const pointsLabel = preview.summary.hasMoreEntries
    ? `Points in latest ${preview.summary.summaryEntryLimit}`
    : 'Lifetime points';
  copy.append(
    create('h1', 'launcher-title', formatTargetUser(preview.context)),
    create(
      'p',
      'launcher-text',
      `Active total: ${preview.summary.activeTotal} · ${pointsLabel}: ${preview.summary.originalPoints} · Decayed: ${preview.summary.decayedPoints} · Reversed: ${preview.summary.reversedEntries}`
    ),
    create(
      'p',
      'launcher-text',
      formatInlineRemovalSummary(preview.summary.removalsByRule)
    )
  );

  const actions = create('div', 'launcher-actions');
  const button = create('button', 'launch-button', 'Open StrikeLedger');
  button.type = 'button';
  const status = create('p', 'launcher-status');
  button.addEventListener('click', (event) => {
    void openExpandedDashboard(event, status);
  });
  actions.append(button, status);

  shell.append(copy, actions);
  app.replaceChildren(shell);
};

const isCurrentModeRender = (
  generation: number,
  mode: DashboardWebViewMode
): boolean => generation === renderGeneration && currentWebViewMode === mode;

type ExpandedViewRequest = {
  modeGeneration: number;
  viewGeneration: number;
  view: DashboardView;
};

const captureExpandedViewRequest = (): ExpandedViewRequest => ({
  modeGeneration: renderGeneration,
  viewGeneration: expandedViewGeneration,
  view: activeView,
});

const activateExpandedView = (view: DashboardView): ExpandedViewRequest => {
  activeView = view;
  expandedViewGeneration += 1;
  return captureExpandedViewRequest();
};

const isCurrentExpandedViewRequest = (
  request: ExpandedViewRequest
): boolean =>
  isCurrentModeRender(request.modeGeneration, 'expanded') &&
  request.viewGeneration === expandedViewGeneration &&
  activeView === request.view;

const renderInlineContent = async (generation: number) => {
  if (!isCurrentModeRender(generation, 'inline')) {
    return;
  }

  renderInlineLauncher();
  try {
    const preview = await fetchJson<InlineProfilePreviewResponse>(
      '/api/inline-profile-preview'
    );
    if (!isCurrentModeRender(generation, 'inline')) {
      return;
    }

    if (preview.status === 'available') {
      renderInlineProfilePreview(preview);
      return;
    }

    if (preview.status === 'history') {
      renderInlineLauncher(
        'Open History',
        'Open the selected user history in expanded mode.'
      );
      return;
    }
  } catch {
    // Keep the generic launcher when preview data is unavailable.
  }
};

const renderStartupError = (error: unknown) => {
  app.replaceChildren(
    create(
      'div',
      'error',
      error instanceof Error ? error.message : 'Unable to load StrikeLedger.'
    )
  );
};

const loadDashboardBootstrap = async () => {
  if (!bootstrapLoad) {
    const requestGeneration = bootstrapGeneration;
    const load = (async () => {
      const response = await fetchJson<BootstrapResponse>('/api/bootstrap');
      if (requestGeneration !== bootstrapGeneration) {
        return;
      }

      bootstrap = response;
      const launch = resolveDashboardLaunch(
        response,
        new URLSearchParams(window.location.search)
      );
      activeView = launch.view;
      activeContextToken = launch.contextToken ?? null;
      activeUserLookup = null;
    });
    const trackedLoad = load().finally(() => {
      if (bootstrapLoad === trackedLoad) {
        bootstrapLoad = null;
      }
    });
    bootstrapLoad = trackedLoad;
  }

  await bootstrapLoad;
};

const startDashboard = async (
  refreshBootstrap = false,
  generation: number
) => {
  if (refreshBootstrap || !bootstrap) {
    await loadDashboardBootstrap();
  }

  if (!isCurrentModeRender(generation, 'expanded')) {
    return;
  }

  const request = activateExpandedView(activeView);
  renderFrame();
  await loadActiveView(request);
};

const renderModeContent = async (mode: DashboardWebViewMode) => {
  renderGeneration += 1;
  const generation = renderGeneration;
  const previousMode = currentWebViewMode;
  currentWebViewMode = mode;

  try {
    if (getDashboardModeContent(mode) === 'dashboard') {
      await startDashboard(
        shouldRefreshDashboardBootstrap({
          mode,
          previousMode,
          hasBootstrap: bootstrap !== null,
        }),
        generation
      );
      return;
    }

    bootstrap = null;
    bootstrapGeneration += 1;
    bootstrapLoad = null;
    activeContextToken = null;
    activeUserLookup = null;
    main = null;
    await renderInlineContent(generation);
  } catch (error) {
    if (isCurrentModeRender(generation, mode)) {
      renderStartupError(error);
    }
  }
};

const start = async () => {
  try {
    addWebViewModeListener((mode) => {
      void renderModeContent(mode);
    });
    await renderModeContent(getWebViewMode());
  } catch (error) {
    renderStartupError(error);
  }
};

void start();
