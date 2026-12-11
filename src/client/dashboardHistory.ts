import { buildCompactEntryRow } from './compactEntryRows';
import {
  create,
  formatCompactDate,
  formatDate,
  formatTargetUser,
  renderMetrics,
  renderToolbar,
  titleCase,
} from './dashboardDom';
import {
  fetchJson,
  type DashboardUserLookup,
  type ViewContext,
} from './dashboardRequests';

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
  moderatorNote?: string;
  createdAtMs: number;
  status: string;
  enforcementInProgress?: boolean;
  canFinishReversalDelivery?: boolean;
  sideEffects: SideEffects;
  reversedAtMs?: number;
  reversedBy?: string;
  reversalSideEffectsStartedBy?: string;
  reversalReason?: string;
  reversalNote?: string;
};

type HistoryResponse = {
  context: ViewContext;
  activeTotal: number | null;
  incomplete?: true;
  canReverse: boolean;
  canAddReversalModNote: boolean;
  entries: LedgerEntryRow[];
  nextOffset: number | null;
  nextCursor?: string;
};

type ReverseResponse = {
  status: 'reversed' | 'already_reversed';
  activeTotal: number | null;
  deliveryStatusUnconfirmed?: boolean;
};

const redditTargetUrl = (permalink: string): string =>
  permalink.startsWith('/') ? `https://www.reddit.com${permalink}` : permalink;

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
    entry.reversalSideEffectsStartedBy &&
    entry.reversalSideEffectsStartedBy !== entry.reversedBy
      ? `Delivery started by u/${entry.reversalSideEffectsStartedBy}`
      : null,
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
      targetElement.href = redditTargetUrl(compactEntry.targetPermalink);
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

    if (entry.moderatorNote) {
      card.append(create('div', 'compact-entry-note', `Moderator note: ${entry.moderatorNote}`));
    }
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
      targetLink.href = redditTargetUrl(entry.targetPermalink);
      targetLink.target = '_blank';
      targetLink.rel = 'noreferrer';
      targetCell.append(targetLink);
    }

    const moderatorCell = create('td', undefined, entry.moderatorUsername);
    if (entry.moderatorNote) {
      moderatorCell.append(create('div', 'cell-note', `Moderator note: ${entry.moderatorNote}`));
    }
    row.append(
      targetCell,
      moderatorCell,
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

type ReverseDialogResult = {
  reversalReason: string;
  reversalNote?: string;
  addNativeModNote: boolean;
};

const showReverseDialog = (
  frame: HTMLElement,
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
    frame.append(dialog);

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

export type HistorySelection = Readonly<
  { contextToken: string } | DashboardUserLookup
>;

type HistoryView = {
  main: HTMLElement;
  selection: HistorySelection | null;
  isCurrent: () => boolean;
};

export const loadDashboardHistory = async ({
  main,
  selection,
  isCurrent,
}: HistoryView): Promise<void> => {
  if (!isCurrent()) {
    return;
  }
  if (!selection) {
    main.replaceChildren(
      renderToolbar('History', 'No selected author'),
      create('div', 'empty', 'Open this view from a post or comment menu item.')
    );
    return;
  }

  let currentPage: HistoryResponse | null = null;
  let historyNotice: string | null = null;
  let reloadGeneration = 0;
  const reversalError = create('div', 'error');
  reversalError.setAttribute('role', 'alert');

  const renderHistory = (page: HistoryResponse) => {
    const children: HTMLElement[] = [
      renderToolbar('History', formatTargetUser(page.context)),
      renderMetrics([['Active total', page.activeTotal ?? 'Unavailable']]),
    ];

    if (historyNotice) {
      children.push(create('div', 'notice', historyNotice));
    }
    if (page.incomplete) {
      children.push(create('div', 'notice', 'Some ledger entries could not be read.'));
    }
    if (reversalError.textContent) {
      children.push(reversalError);
    }

    if (page.entries.length === 0) {
      children.push(
        create(
          'div',
          'empty',
          page.incomplete ? 'No readable ledger entries.' : 'No ledger entries.'
        )
      );
    } else {
      children.push(
        renderEntryTable(page.entries, {
          ...(page.canReverse
            ? {
                onReverse: (entry: LedgerEntryRow) => {
                  void reverseEntry(entry, page.canAddReversalModNote);
                },
              }
            : {}),
        })
      );
    }

    const continuation = page.nextCursor ?? page.nextOffset;
    if (continuation !== null) {
      const loadMore = create('button', 'load-more', 'Load more');
      loadMore.type = 'button';
      const pageError = create('div', 'error');
      pageError.hidden = true;
      pageError.setAttribute('role', 'alert');
      loadMore.addEventListener('click', async () => {
        loadMore.disabled = true;
        pageError.hidden = true;
        try {
          await loadPage(continuation);
        } catch (error) {
          if (isCurrent() && loadMore.isConnected) {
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

  const loadPage = async (continuation: number | string) => {
    if (!isCurrent()) {
      return;
    }

    const firstPage = continuation === 0;
    const params = new URLSearchParams(
      typeof continuation === 'string'
        ? { cursor: continuation }
        : { offset: String(continuation) }
    );
    if ('contextToken' in selection) {
      params.set('contextToken', selection.contextToken);
    } else {
      params.set(selection.keyField, selection.value);
    }

    if (firstPage) {
      reloadGeneration += 1;
    }
    const generation = reloadGeneration;
    const pageAtStart = currentPage;
    const isCurrentLoad = () =>
      isCurrent() &&
      generation === reloadGeneration &&
      (firstPage || currentPage === pageAtStart);

    let response: HistoryResponse;
    try {
      response = await fetchJson<HistoryResponse>(`/api/history?${params}`);
    } catch (error) {
      if (isCurrentLoad()) {
        throw error;
      }
      return;
    }
    if (!isCurrentLoad()) {
      return;
    }

    currentPage =
      !firstPage && pageAtStart
        ? {
            ...response,
            activeTotal:
              pageAtStart.activeTotal === null ? null : response.activeTotal,
            ...(pageAtStart.incomplete ? { incomplete: true } : {}),
            entries: [...pageAtStart.entries, ...response.entries],
          }
        : response;
    renderHistory(currentPage);
  };

  const reverseEntry = async (
    entry: LedgerEntryRow,
    canAddNativeModNote: boolean
  ) => {
    if (!isCurrent()) {
      return;
    }
    const reversal = entry.canFinishReversalDelivery
      ? {}
      : await showReverseDialog(
          main.parentElement ?? main,
          entry,
          canAddNativeModNote
        );
    if (!reversal || !isCurrent()) {
      return;
    }

    reversalError.remove();
    reversalError.textContent = '';
    let notice: string | null = null;
    try {
      const response = await fetch('/api/reverse', {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          entryId: entry.entryId,
          ...('contextToken' in selection
            ? { contextToken: selection.contextToken }
            : {}),
          ...reversal,
        }),
      });

      if (response.status === 409) {
        throw new Error('Enforcement is still in progress. Try again shortly.');
      }
      if (response.status === 503) {
        const failure = await response.json().catch(() => null);
        if (failure?.error === 'reversal_write_unconfirmed') {
          notice =
            'StrikeLedger could not confirm the reversal save. Review History before retrying.';
          historyNotice = notice;
          await loadPage(0);
          return;
        }
      }
      if (!response.ok) {
        throw new Error(`Reversal failed with ${response.status}.`);
      }

      const result = (await response.json()) as ReverseResponse;
      if (!isCurrent()) {
        return;
      }
      if (result.activeTotal === null) {
        notice = 'Reversal recorded. Active total is unavailable.';
      } else if (result.deliveryStatusUnconfirmed) {
        notice =
          'Reversal recorded. Final Reddit delivery status could not be confirmed.';
      } else if (result.status === 'already_reversed') {
        notice = 'Strike was already reversed.';
      } else {
        notice = entry.canFinishReversalDelivery
          ? 'Reversal delivery processed. See History for the outcome.'
          : 'Strike reversed.';
      }
      historyNotice = notice;
      await loadPage(0);
    } catch (error) {
      if (!isCurrent()) {
        return;
      }
      const message =
        error instanceof Error ? error.message : 'Request failed.';
      if (notice) {
        main.replaceChildren(
          create(
            'div',
            'error',
            `${notice} History refresh failed. ${message}`
          )
        );
      } else {
        reversalError.textContent = message;
        if (!reversalError.isConnected) {
          main.prepend(reversalError);
        }
      }
    }
  };

  await loadPage(0);
};
