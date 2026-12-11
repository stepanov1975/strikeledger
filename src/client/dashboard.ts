import './dashboard.css';
import {
  addWebViewModeListener,
  getWebViewMode,
  requestExpandedMode,
} from '@devvit/client';
import {
  DASHBOARD_ENTRYPOINT,
  EXPANDED_DASHBOARD_VIEWS,
  formatInlineRemovalSummary,
  resolveDashboardLaunch,
  shouldKeepDashboardContext,
  type BootstrapResponse,
  type DashboardWebViewMode,
  type DashboardView,
} from './dashboardLaunch';
import { loadDashboardAdmin } from './dashboardAdmin';
import {
  create,
  formatCompactDate,
  formatTargetUser,
  renderMetrics,
  renderToolbar,
  settingsSection,
  titleCase,
} from './dashboardDom';
import {
  loadDashboardHistory,
  type HistorySelection,
} from './dashboardHistory';
import {
  fetchJson,
  type DashboardUserLookup,
  type ViewContext,
} from './dashboardRequests';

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

type SelfSummaryEntry = {
  createdAtMs: number;
  ruleLabel: string;
  activePoints: number;
};

type SelfSummaryResponse = {
  subredditName: string;
  username: string;
  activeTotal: number | null;
  incomplete?: true;
  entries: SelfSummaryEntry[];
};

const app = document.querySelector<HTMLDivElement>('#app');
if (!app) {
  throw new Error('Missing #app root.');
}

let bootstrap: BootstrapResponse | null = null;
let historySelection: HistorySelection | null = null;
let activeView: DashboardView = 'settings';
let main: HTMLElement | null = null;
let currentWebViewMode: DashboardWebViewMode | null = null;
let renderGeneration = 0;
let expandedViewGeneration = 0;
let expandedLoadFailed = false;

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

const dashboardViewLabel = (view: DashboardView): string =>
  view === 'settings' ? 'Admin' : titleCase(view);

const setActiveView = async (view: DashboardView) => {
  if (view === 'settings' && view === activeView && !expandedLoadFailed) {
    return;
  }
  if (!shouldKeepDashboardContext(view)) {
    historySelection = null;
  }
  const request = activateExpandedView(view);
  renderFrame();
  await loadActiveView(request);
};

const showError = (message: string) => {
  main?.replaceChildren(create('div', 'error', message));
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
    renderMetrics([['Total points', summary?.activeTotal ?? 'Unavailable']]),
    settingsSection(
      'History',
      'Only your own compact StrikeLedger history is shown.',
      ...(summary?.incomplete
        ? [create('div', 'notice', 'Some ledger entries could not be read.')]
        : []),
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

const openUserLookupHistory = (lookup: DashboardUserLookup) => {
  historySelection = lookup;
  const request = activateExpandedView('history');
  renderFrame();
  void loadActiveView(request);
};

const loadActiveView = async (request: ExpandedViewRequest) => {
  try {
    if (request.view === 'limited') {
      await loadLimitedAccess(request);
    } else if (main) {
      const isCurrent = () => isCurrentExpandedViewRequest(request);
      if (request.view === 'history') {
        await loadDashboardHistory({
          main,
          selection: historySelection,
          isCurrent,
        });
      } else {
        await loadDashboardAdmin({
          main,
          isCurrent,
          openHistory: openUserLookupHistory,
        });
      }
    }
  } catch (error) {
    if (isCurrentExpandedViewRequest(request)) {
      expandedLoadFailed = true;
      showError(error instanceof Error ? error.message : 'Request failed.');
    }
  }
};

// Expansion can reload the webview. Keep only the clicked tab's one-use hint.
const launchTokenKey = 'strikeledger:launchToken';
let launchToken: string | undefined;

const setLaunchToken = (token?: string) => {
  launchToken = token;
  try {
    if (token) {
      sessionStorage.setItem(launchTokenKey, token);
    } else {
      sessionStorage.removeItem(launchTokenKey);
    }
  } catch {
    // The in-memory hint still works in webviews that disable storage.
  }
};

const getLaunchToken = () => {
  try {
    return launchToken ?? sessionStorage.getItem(launchTokenKey);
  } catch {
    return launchToken;
  }
};

const openExpandedDashboard = async (
  event: MouseEvent,
  status: HTMLElement,
  contextToken?: string
) => {
  status.textContent = '';
  setLaunchToken(contextToken);
  try {
    await requestExpandedMode(event, DASHBOARD_ENTRYPOINT);
  } catch (error) {
    setLaunchToken();
    status.textContent =
      error instanceof Error
        ? error.message
        : 'Unable to open StrikeLedger.';
  }
};

const renderInlineLauncher = (
  buttonLabel = 'Open StrikeLedger',
  description = 'Open the moderation dashboard in expanded mode.',
  contextToken?: string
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
    void openExpandedDashboard(event, status, contextToken);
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
    void openExpandedDashboard(event, status, preview.contextToken);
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
  expandedLoadFailed = false;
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
        'Open the selected user history in expanded mode.',
        preview.contextToken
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

const startDashboard = async (generation: number) => {
  if (!bootstrap) {
    const token = getLaunchToken();
    const response = await fetchJson<BootstrapResponse>(
      token ? `/api/bootstrap?contextToken=${encodeURIComponent(token)}` : '/api/bootstrap'
    );
    if (!isCurrentModeRender(generation, 'expanded')) {
      return;
    }

    setLaunchToken();
    bootstrap = response;
    const launch = resolveDashboardLaunch(
      response,
      new URLSearchParams(window.location.search)
    );
    activeView = launch.view;
    historySelection = launch.contextToken
      ? { contextToken: launch.contextToken }
      : null;
  }

  const request = activateExpandedView(activeView);
  renderFrame();
  await loadActiveView(request);
};

const renderModeContent = async (mode: DashboardWebViewMode) => {
  if (mode === currentWebViewMode && !expandedLoadFailed) {
    return;
  }

  currentWebViewMode = mode;
  expandedLoadFailed = false;
  renderGeneration += 1;
  const generation = renderGeneration;

  try {
    if (mode === 'expanded') {
      await startDashboard(generation);
      return;
    }

    bootstrap = null;
    historySelection = null;
    main = null;
    await renderInlineContent(generation);
  } catch (error) {
    if (isCurrentModeRender(generation, mode)) {
      expandedLoadFailed = mode === 'expanded';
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
