// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';

const devvitClient = vi.hoisted(() => ({
  mode: 'inline' as 'inline' | 'expanded',
  listeners: [] as Array<(mode: 'inline' | 'expanded') => void>,
  requestExpandedMode: vi.fn(),
}));

vi.mock('@devvit/client', () => ({
  addWebViewModeListener: (callback: (mode: 'inline' | 'expanded') => void) => {
    devvitClient.listeners.push(callback);
  },
  getWebViewMode: () => devvitClient.mode,
  requestExpandedMode: devvitClient.requestExpandedMode,
}));

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolver, rejecter) => {
    resolve = resolver;
    reject = rejecter;
  });
  return { promise, resolve, reject };
};

const waitFor = async (assertion: () => void) => {
  let lastError: unknown;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      assertion();
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }
  throw lastError;
};

const settingsResponse = {
  subredditName: 'testsub',
  canManage: false,
  config: {
    schemaVersion: 1,
    revision: 1,
    actionPoints: {
      warn: 1,
      warn_remove: 2,
      warn_nsfw: 3,
    },
    decayAmount: 1,
    decayIntervalDays: 30,
    defaultPublicCommentTemplate: 'Public notice',
    defaultPrivateUserNoticeTemplate: 'Private notice',
    defaultZeroPointPrivateUserNoticeTemplate: 'Zero point notice',
    defaultNativeModNoteTemplate: 'Mod note',
    defaultZeroPointNativeModNoteTemplate: 'Zero point mod note',
    userNoticesEnabled: true,
    distinguishAppComments: false,
    stickyAppComments: {
      warn: false,
      warn_remove: false,
      warn_nsfw: false,
    },
    lockAppComments: false,
    nativeModNotesEnabled: true,
    reversalNativeModNotesEnabled: true,
    rules: [],
  },
};

const historyEntry = {
  entryId: 'entry-1',
  username: 'target-user',
  targetPermalink: 'https://reddit.com/r/testsub/comments/example',
  actionLabel: 'Warn',
  ruleLabel: 'Rule 1',
  originalPoints: 1,
  activePoints: 1,
  moderatorUsername: 'mod-a',
  createdAtMs: 0,
  status: 'succeeded',
  sideEffects: {},
};

const historyResponse = (canReverse: boolean, entries = [historyEntry]) => ({
  context: { subredditName: 'testsub', userKey: 'id:t2_user' },
  activeTotal: 1,
  canAddReversalModNote: false,
  canReverse,
  entries,
  nextOffset: null,
});

const expandedBootstrap = (view: 'history' | 'settings') => ({
  view,
  subredditName: 'testsub',
  moderatorUsername: 'mod-a',
  hasPendingBootstrap: view === 'history',
  ...(view === 'history' ? { contextToken: 'view-token' } : {}),
});

const buttonByText = (text: string): HTMLButtonElement => {
  const button = Array.from(document.querySelectorAll('button')).find(
    (candidate) => candidate.textContent === text
  );
  expect(button).toBeInstanceOf(HTMLButtonElement);
  return button as HTMLButtonElement;
};

describe('dashboard startup', () => {
  beforeEach(() => {
    vi.resetModules();
    devvitClient.mode = 'inline';
    devvitClient.listeners.length = 0;
    devvitClient.requestExpandedMode.mockReset();
    Object.defineProperty(HTMLDialogElement.prototype, 'close', {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.removeAttribute('open');
      },
    });
    document.body.innerHTML = '<div id="app"></div>';
  });

  it.each(['replace', 'sync-labels-order', 'add-missing'])(
    'preserves rule IDs and point overrides when Reddit reorders rules in %s mode',
    async (mode) => {
      devvitClient.mode = 'expanded';
      const rules = [
        {
          id: 'rule-1',
          label: 'Rule 1 - Harassment',
          enabled: true,
          pointOverrides: { warn: 9 },
        },
        {
          id: 'rule-2',
          label: 'Rule 2 - Spam',
          enabled: true,
          pointOverrides: { warn: 2 },
        },
        {
          id: 'rule-3',
          label: 'Rule 3 - + only',
          enabled: true,
          pointOverrides: { warn: 3 },
        },
        {
          id: 'rule-4',
          label: 'Rule 4 - 21+ only',
          enabled: true,
          pointOverrides: { warn: 4 },
        },
      ];
      vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
        switch (String(input)) {
          case '/api/bootstrap':
            return jsonResponse(expandedBootstrap('settings'));
          case '/api/settings/reddit-rules':
            return jsonResponse({
              rules: [
                { id: 'rule-1', label: 'Rule 1 - Spam', redditShortName: 'Spam' },
                { id: 'rule-2', label: 'Rule 2 - Harassment', redditShortName: 'Harassment' },
                { id: 'rule-3', label: 'Rule 3 - 21+ only', redditShortName: 'Rule 3: 21+ only' },
                { id: 'rule-4', label: 'Rule 4 - 18+ only', redditShortName: '18+ only' },
              ],
            });
          default:
            return jsonResponse({
              ...settingsResponse,
              canManage: true,
              config: { ...settingsResponse.config, rules },
            });
        }
      }));
      await import('./dashboard');
      await waitFor(() => buttonByText('Import from Reddit rules'));
      buttonByText('Import from Reddit rules').click();
      await waitFor(() => buttonByText('Apply import preview'));
      document.querySelector<HTMLSelectElement>('.rule-import-preview select')!.value = mode;
      buttonByText('Apply import preview').click();

      expect(document.querySelector('.rule-import-preview .error')?.textContent)
        .toContain('Resolve the ambiguous rule name');
      const legacyLabel = document.querySelectorAll<HTMLInputElement>(
        '[data-rule-field="label"]'
      )[2]!;
      expect(legacyLabel.value).toBe('Rule 3 - + only');
      legacyLabel.value = 'Rule 3 - 18+ only';
      buttonByText('Apply import preview').click();

      const rows = Array.from(document.querySelectorAll('[data-rule-row]'));
      expect(
        rows.map((row) =>
          ['id', 'label', 'point-warn'].map((key) =>
            row.querySelector<HTMLInputElement>(`[data-rule-field="${key}"]`)?.value
          )
        )
      ).toEqual(
        mode === 'add-missing'
          ? [
              ['rule-1', 'Rule 1 - Harassment', '9'],
              ['rule-2', 'Rule 2 - Spam', '2'],
              ['rule-3', 'Rule 3 - 18+ only', '3'],
              ['rule-4', 'Rule 4 - 21+ only', '4'],
            ]
          : [
              ['rule-2', 'Rule 1 - Spam', '2'],
              ['rule-1', 'Rule 2 - Harassment', '9'],
              ['rule-4', 'Rule 3 - 21+ only', '4'],
              ['rule-3', 'Rule 4 - 18+ only', '3'],
            ]
      );
    }
  );

  it.each([
    { nextPage: { nextOffset: 25 }, expectedQuery: 'offset=25' },
    {
      nextPage: { nextOffset: 25, nextCursor: '1000:entry-1' },
      expectedQuery: 'cursor=1000%3Aentry-1',
    },
  ])('loads $expectedQuery once and reports a fetch failure inline', async ({
    nextPage,
    expectedQuery,
  }) => {
    devvitClient.mode = 'expanded';
    const secondPage = deferred<Response>();
    const fetchMock = vi.fn((input: string | URL | Request) => {
      const url = String(input);
      if (url === '/api/bootstrap') {
        return Promise.resolve(jsonResponse(expandedBootstrap('history')));
      }
      if (url.includes(expectedQuery)) {
        return secondPage.promise;
      }
      return Promise.resolve(
        jsonResponse({ ...historyResponse(true), ...nextPage })
      );
    });
    vi.stubGlobal('fetch', fetchMock);
    await import('./dashboard');
    await waitFor(() => buttonByText('Load more'));
    const firstButton = buttonByText('Load more');
    firstButton.click();
    firstButton.click();
    expect(
      fetchMock.mock.calls.filter(([url]) => String(url).includes(expectedQuery))
    ).toHaveLength(1);
    secondPage.resolve(jsonResponse({}, 503));
    await waitFor(() =>
      expect(document.querySelector('.error')?.textContent).toContain('503')
    );
    expect(buttonByText('Load more').disabled).toBe(false);
    expect(
      document.querySelector('.compact-entry-list')?.children
    ).toHaveLength(1);
  });

  it.each([
    [0, false, 'Reversal delivery processed. See History for the outcome.'],
    [
      0,
      true,
      'Reversal recorded. Final Reddit delivery status could not be confirmed.',
    ],
    [null, true, 'Reversal recorded. Active total is unavailable.'],
  ] as const)(
    'finishes recorded reversal delivery without a new reason when total is %s and delivery unconfirmed is %s',
    async (activeTotal, unconfirmed, expectedNotice) => {
      devvitClient.mode = 'expanded';
      const entry = {
        ...historyEntry,
        status: 'reversed',
        canFinishReversalDelivery: true,
      };
      const fetchMock = vi.fn(
        async (input: string | URL | Request, options?: RequestInit) => {
          switch (String(input)) {
            case '/api/bootstrap':
              return jsonResponse(expandedBootstrap('history'));
            case '/api/reverse':
              expect(JSON.parse(String(options?.body))).toEqual({
                entryId: entry.entryId,
                contextToken: 'view-token',
              });
              return jsonResponse({
                status: 'reversed',
                activeTotal,
                ...(unconfirmed ? { deliveryStatusUnconfirmed: true } : {}),
              });
            default:
              return jsonResponse(historyResponse(true, [entry]));
          }
        }
      );
      vi.stubGlobal('fetch', fetchMock);
      await import('./dashboard');
      await waitFor(() => buttonByText('Finish reversal'));
      buttonByText('Finish reversal').click();
      await waitFor(() =>
        expect(document.querySelector('.notice')?.textContent).toBe(
          expectedNotice
        )
      );
      expect(document.querySelector('dialog')).toBeNull();
    }
  );

  it('reuses the in-flight expanded bootstrap request for duplicate expanded callbacks', async () => {
    devvitClient.mode = 'expanded';
    const bootstrap = deferred<Response>();
    const fetchMock = vi.fn((input: string | URL | Request) => {
      const url = String(input);
      if (url === '/api/bootstrap') {
        return bootstrap.promise;
      }
      if (url.startsWith('/api/history')) {
        return Promise.resolve(
          jsonResponse({
            context: { subredditName: 'testsub', userKey: 'id:t2_user' },
            activeTotal: 0,
            canAddReversalModNote: false,
            entries: [],
            nextOffset: null,
          })
        );
      }
      return Promise.resolve(jsonResponse(settingsResponse));
    });
    vi.stubGlobal('fetch', fetchMock);

    await import('./dashboard');
    expect(fetchMock).toHaveBeenCalledWith('/api/bootstrap', expect.anything());

    devvitClient.listeners[0]?.('expanded');

    expect(
      fetchMock.mock.calls.filter(([url]) => String(url) === '/api/bootstrap')
    ).toHaveLength(1);

    bootstrap.resolve(
      jsonResponse({
        view: 'history',
        subredditName: 'testsub',
        moderatorUsername: 'mod-a',
        hasPendingBootstrap: true,
        contextToken: 'view-token',
      })
    );
    await waitFor(() =>
      expect(document.querySelector('.shell')).not.toBeNull()
    );
  });

  it.each([
    ['another expanded notification', false],
    ['clicking the selected Admin tab', true],
  ] as const)(
    'keeps an Admin draft after %s',
    async (_trigger, viaTab) => {
      devvitClient.mode = 'expanded';
      const fetchMock = vi.fn(async (input: string | URL | Request) =>
        String(input) === '/api/bootstrap'
          ? jsonResponse(expandedBootstrap('settings'))
          : jsonResponse({ ...settingsResponse, canManage: true })
      );
      vi.stubGlobal('fetch', fetchMock);

      await import('./dashboard');
      await waitFor(() => buttonByText('Save admin changes'));
      const draft =
        document.querySelector<HTMLTextAreaElement>('.config-json-editor')!;
      draft.value = '{"rules": []}';

      if (viaTab) {
        buttonByText('Admin').click();
      } else {
        devvitClient.listeners[0]?.('expanded');
      }
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(draft.isConnected).toBe(true);
      expect(draft.value).toBe('{"rules": []}');
      expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
        '/api/bootstrap',
        '/api/settings',
      ]);
    }
  );

  it('refreshes the selected History tab when it is clicked again', async () => {
    devvitClient.mode = 'expanded';
    let historyRequests = 0;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      if (String(input) === '/api/bootstrap') {
        return jsonResponse(expandedBootstrap('history'));
      }
      historyRequests += 1;
      const ruleLabel =
        historyRequests === 1 ? 'Original rule' : 'Updated rule';
      return jsonResponse(
        historyResponse(false, [{ ...historyEntry, ruleLabel }])
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    await import('./dashboard');
    await waitFor(() =>
      expect(document.querySelector('.content')?.textContent).toContain(
        'Original rule'
      )
    );
    buttonByText('History').click();
    await waitFor(() =>
      expect(document.querySelector('.content')?.textContent).toContain(
        'Updated rule'
      )
    );
    expect(historyRequests).toBe(2);
  });

  it.each(['available', 'history'])('keeps the %s launch token across expansion and reload', async (status) => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === '/api/inline-profile-preview') {
        return jsonResponse({
          status,
          contextToken: 'alice',
          context: { authorName: 'Alice' },
          summary: {
            activeTotal: 1,
            originalPoints: 1,
            decayedPoints: 0,
            reversedEntries: 0,
            removalsByRule: {},
            hasMoreEntries: false,
          },
        });
      }
      if (url.startsWith('/api/bootstrap')) {
        return jsonResponse({ ...expandedBootstrap('history'), contextToken: 'alice' });
      }
      const entry = { ...historyEntry, moderatorNote: 'Exception through Friday' };
      return jsonResponse(historyResponse(false, [entry]));
    });
    vi.stubGlobal('fetch', fetchMock);
    await import('./dashboard');
    const label = status === 'history' ? 'Open History' : 'Open StrikeLedger';
    await waitFor(() => status === 'history'
      ? buttonByText(label)
      : expect(document.body.textContent).toContain('Alice'));
    buttonByText(label).click();
    devvitClient.mode = 'expanded';
    if (status === 'available') {
      vi.resetModules();
      await import('./dashboard');
    } else {
      devvitClient.listeners[0]?.('expanded');
    }
    await waitFor(() => expect(document.querySelector('tbody')).not.toBeNull());
    expect(fetchMock).toHaveBeenCalledWith('/api/bootstrap?contextToken=alice', expect.anything());
    expect(sessionStorage.getItem('strikeledger:launchToken')).toBeNull();
    for (const selector of ['tbody', '.compact-entry-card']) {
      expect(document.querySelector(selector)?.textContent).toContain('Exception through Friday');
    }
  });

  it('loads one preview per inline mode entry', async () => {
    const firstPreview = deferred<Response>();
    let previews = 0;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      switch (String(input)) {
        case '/api/inline-profile-preview':
          previews += 1;
          return previews === 1
            ? firstPreview.promise
            : jsonResponse({ status: 'unavailable' });
        case '/api/bootstrap':
          return jsonResponse(expandedBootstrap('settings'));
        default:
          return jsonResponse(settingsResponse);
      }
    });
    vi.stubGlobal('fetch', fetchMock);

    await import('./dashboard');
    devvitClient.listeners[0]?.('inline');
    firstPreview.resolve(jsonResponse({ status: 'history' }));
    await waitFor(() => buttonByText('Open History'));
    devvitClient.listeners[0]?.('inline');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(previews).toBe(1);
    buttonByText('Open History');

    devvitClient.mode = 'expanded';
    devvitClient.listeners[0]?.('expanded');
    await waitFor(() =>
      expect(document.querySelector('.content h2')).not.toBeNull()
    );

    devvitClient.mode = 'inline';
    devvitClient.listeners[0]?.('inline');
    await waitFor(() => buttonByText('Open StrikeLedger'));
    expect(previews).toBe(2);
  });

  it.each([
    ['/api/bootstrap', 'another expanded notification', false],
    ['/api/settings', 'another expanded notification', false],
    ['/api/settings', 'clicking the selected Admin tab', true],
  ] as const)(
    'retries a failed expanded startup from %s after %s',
    async (failureUrl, _trigger, viaTab) => {
      devvitClient.mode = 'expanded';
      let failed = false;
      const fetchMock = vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url === failureUrl && !failed) {
          failed = true;
          return jsonResponse({}, 503);
        }
        return url === '/api/bootstrap'
          ? jsonResponse(expandedBootstrap('settings'))
          : jsonResponse({ ...settingsResponse, canManage: true });
      });
      vi.stubGlobal('fetch', fetchMock);

      await import('./dashboard');
      await waitFor(() =>
        expect(document.querySelector('.error')?.textContent).toContain('503')
      );

      if (viaTab) {
        buttonByText('Admin').click();
      } else {
        devvitClient.listeners[0]?.('expanded');
      }
      await waitFor(() => buttonByText('Save admin changes'));
      expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual(
        failureUrl === '/api/bootstrap'
          ? ['/api/bootstrap', '/api/bootstrap', '/api/settings']
          : ['/api/bootstrap', '/api/settings', '/api/settings']
      );
    }
  );

  it('starts a fresh bootstrap after inline re-entry and ignores the stale response', async () => {
    devvitClient.mode = 'expanded';
    const bootstrapA = deferred<Response>();
    const bootstrapB = deferred<Response>();
    let bootstrapRequests = 0;
    const fetchMock = vi.fn((input: string | URL | Request) => {
      const url = String(input);
      if (url === '/api/bootstrap') {
        bootstrapRequests += 1;
        return bootstrapRequests === 1 ? bootstrapA.promise : bootstrapB.promise;
      }
      if (url === '/api/inline-profile-preview') {
        return Promise.resolve(
          jsonResponse({ status: 'unavailable', subredditName: 'testsub' })
        );
      }
      if (url.startsWith('/api/history')) {
        return Promise.resolve(
          jsonResponse(
            historyResponse(true, [
              { ...historyEntry, ruleLabel: 'Stale Bootstrap History' },
            ])
          )
        );
      }
      return Promise.resolve(jsonResponse({ ...settingsResponse, canManage: true }));
    });
    vi.stubGlobal('fetch', fetchMock);

    await import('./dashboard');
    expect(bootstrapRequests).toBe(1);

    devvitClient.mode = 'inline';
    devvitClient.listeners[0]?.('inline');
    await waitFor(() =>
      expect(document.querySelector('.launcher-shell')).not.toBeNull()
    );

    devvitClient.mode = 'expanded';
    devvitClient.listeners[0]?.('expanded');
    await waitFor(() => expect(bootstrapRequests).toBe(2));

    bootstrapA.resolve(jsonResponse(expandedBootstrap('history')));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(document.querySelector('.launcher-shell')).not.toBeNull();
    expect(document.body.textContent).not.toContain('Stale Bootstrap History');

    bootstrapB.resolve(jsonResponse(expandedBootstrap('settings')));
    await waitFor(() =>
      expect(document.querySelector('.content')?.textContent).toContain('Admin')
    );
    expect(document.body.textContent).not.toContain('Stale Bootstrap History');
  });

  it('keeps a fresh bootstrap pending when the pre-inline request rejects', async () => {
    devvitClient.mode = 'expanded';
    const bootstrapA = deferred<Response>();
    const bootstrapB = deferred<Response>();
    let bootstrapRequests = 0;
    const fetchMock = vi.fn((input: string | URL | Request) => {
      const url = String(input);
      if (url === '/api/bootstrap') {
        bootstrapRequests += 1;
        return bootstrapRequests === 1 ? bootstrapA.promise : bootstrapB.promise;
      }
      if (url === '/api/inline-profile-preview') {
        return Promise.resolve(
          jsonResponse({ status: 'unavailable', subredditName: 'testsub' })
        );
      }
      return Promise.resolve(jsonResponse({ ...settingsResponse, canManage: true }));
    });
    vi.stubGlobal('fetch', fetchMock);

    await import('./dashboard');

    devvitClient.mode = 'inline';
    devvitClient.listeners[0]?.('inline');
    await waitFor(() =>
      expect(document.querySelector('.launcher-shell')).not.toBeNull()
    );

    devvitClient.mode = 'expanded';
    devvitClient.listeners[0]?.('expanded');
    await waitFor(() => expect(bootstrapRequests).toBe(2));

    bootstrapA.reject(new Error('Stale bootstrap failed.'));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(document.querySelector('#app > .error')).toBeNull();
    expect(document.querySelector('.launcher-shell')).not.toBeNull();

    bootstrapB.resolve(jsonResponse(expandedBootstrap('settings')));
    await waitFor(() =>
      expect(document.querySelector('.content')?.textContent).toContain('Admin')
    );
  });

  it('does not let a stale inline preview repaint after expanded mode renders', async () => {
    const inlinePreview = deferred<Response>();
    const fetchMock = vi.fn((input: string | URL | Request) => {
      const url = String(input);
      if (url === '/api/inline-profile-preview') {
        return inlinePreview.promise;
      }
      if (url === '/api/bootstrap') {
        return Promise.resolve(
          jsonResponse({
            view: 'settings',
            subredditName: 'testsub',
            moderatorUsername: 'mod-a',
            hasPendingBootstrap: false,
          })
        );
      }
      return Promise.resolve(jsonResponse(settingsResponse));
    });
    vi.stubGlobal('fetch', fetchMock);

    await import('./dashboard');
    expect(
      fetchMock.mock.calls.some(([url]) => String(url) === '/api/bootstrap')
    ).toBe(false);

    devvitClient.mode = 'expanded';
    devvitClient.listeners[0]?.('expanded');
    await waitFor(() =>
      expect(document.querySelector('.shell')).not.toBeNull()
    );

    inlinePreview.resolve(
      jsonResponse({
        status: 'available',
        subredditName: 'testsub',
        contextToken: 'view-token',
        context: { subredditName: 'testsub', authorName: 'target-user' },
        summary: {
          activeTotal: 3,
          originalPoints: 3,
          decayedPoints: 0,
          reversedEntries: 0,
          removalsByRule: {},
          hasMoreEntries: false,
          summaryEntryLimit: 25,
        },
      })
    );

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(document.querySelector('.shell')).not.toBeNull();
    expect(document.querySelector('.launcher-shell')).toBeNull();
  });

  it('does not let a stale expanded bootstrap error replace inline content', async () => {
    devvitClient.mode = 'expanded';
    const bootstrap = deferred<Response>();
    const fetchMock = vi.fn((input: string | URL | Request) => {
      const url = String(input);
      if (url === '/api/bootstrap') {
        return bootstrap.promise;
      }
      if (url === '/api/inline-profile-preview') {
        return Promise.resolve(
          jsonResponse({ status: 'unavailable', subredditName: 'testsub' })
        );
      }
      return Promise.resolve(jsonResponse(settingsResponse));
    });
    vi.stubGlobal('fetch', fetchMock);

    await import('./dashboard');
    devvitClient.mode = 'inline';
    devvitClient.listeners[0]?.('inline');
    await waitFor(() =>
      expect(document.querySelector('.launcher-shell')).not.toBeNull()
    );

    bootstrap.resolve(
      new Response('bootstrap unavailable', {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(document.querySelector('.launcher-shell')).not.toBeNull();
    expect(document.querySelector('#app > .error')).toBeNull();
  });

  it('renders expanded Admin without Profile tab or lookup action', async () => {
    devvitClient.mode = 'expanded';
    const fetchMock = vi.fn((input: string | URL | Request) => {
      const url = String(input);
      if (url === '/api/bootstrap') {
        return Promise.resolve(
          jsonResponse({
            view: 'settings',
            subredditName: 'testsub',
            moderatorUsername: 'mod-a',
            hasPendingBootstrap: false,
          })
        );
      }
      if (url === '/api/settings') {
        return Promise.resolve(
          jsonResponse({
            ...settingsResponse,
            canManage: true,
          })
        );
      }
      return Promise.resolve(jsonResponse({}));
    });
    vi.stubGlobal('fetch', fetchMock);

    await import('./dashboard');

    await waitFor(() =>
      expect(document.querySelector('.shell')).not.toBeNull()
    );

    const tabLabels = Array.from(document.querySelectorAll('.tab')).map(
      (button) => button.textContent
    );
    const buttonLabels = Array.from(document.querySelectorAll('button')).map(
      (button) => button.textContent
    );
    expect(tabLabels).toEqual(['History', 'Admin']);
    expect(buttonLabels).not.toContain('Profile');
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).startsWith('/api/profile'))
    ).toBe(false);
  });

  it('links Reddit-relative History targets to Reddit in both layouts', async () => {
    devvitClient.mode = 'expanded';
    const targetPermalink = '/r/testsub/comments/example';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) =>
        String(input) === '/api/bootstrap'
          ? jsonResponse(expandedBootstrap('history'))
          : jsonResponse(historyResponse(false, [{ ...historyEntry, targetPermalink }]))
      )
    );

    await import('./dashboard');
    await waitFor(() =>
      expect(
        Array.from(
          document.querySelectorAll<HTMLAnchorElement>('.content a'),
          ({ href }) => href
        )
      ).toEqual(Array(2).fill(`https://www.reddit.com${targetPermalink}`))
    );
  });

  it('renders Reverse controls only when History grants reversal permission', async () => {
    devvitClient.mode = 'expanded';
    const fetchMock = vi.fn((input: string | URL | Request) => {
      const url = String(input);
      if (url === '/api/bootstrap') {
        return Promise.resolve(jsonResponse(expandedBootstrap('history')));
      }
      if (url.startsWith('/api/history')) {
        return Promise.resolve(jsonResponse(historyResponse(false)));
      }
      return Promise.resolve(jsonResponse(settingsResponse));
    });
    vi.stubGlobal('fetch', fetchMock);

    await import('./dashboard');
    await waitFor(() =>
      expect(document.querySelector('.entry-list')).not.toBeNull()
    );

    expect(Array.from(document.querySelectorAll('button'))).not.toContainEqual(
      expect.objectContaining({ textContent: 'Reverse' })
    );
  });

  it('does not let a delayed History response overwrite a later Admin render', async () => {
    devvitClient.mode = 'expanded';
    const history = deferred<Response>();
    const fetchMock = vi.fn((input: string | URL | Request) => {
      const url = String(input);
      if (url === '/api/bootstrap') {
        return Promise.resolve(jsonResponse(expandedBootstrap('history')));
      }
      if (url.startsWith('/api/history')) {
        return history.promise;
      }
      return Promise.resolve(jsonResponse(settingsResponse));
    });
    vi.stubGlobal('fetch', fetchMock);

    await import('./dashboard');
    await waitFor(() => expect(document.querySelector('.shell')).not.toBeNull());

    buttonByText('Admin').click();
    await waitFor(() =>
      expect(document.querySelector('.content')?.textContent).toContain('Admin')
    );

    history.resolve(
      jsonResponse(
        historyResponse(true, [
          { ...historyEntry, ruleLabel: 'Delayed History Rule' },
        ])
      )
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(document.querySelector('.content')?.textContent).toContain('Admin');
    expect(document.querySelector('.content')?.textContent).not.toContain(
      'Delayed History Rule'
    );
  });

  it('does not let History A overwrite History B after an Admin round trip', async () => {
    devvitClient.mode = 'expanded';
    const historyA = deferred<Response>();
    let historyRequests = 0;
    const fetchMock = vi.fn((input: string | URL | Request) => {
      const url = String(input);
      if (url === '/api/bootstrap') {
        return Promise.resolve(jsonResponse(expandedBootstrap('history')));
      }
      if (url.startsWith('/api/history')) {
        historyRequests += 1;
        if (historyRequests === 1) {
          return historyA.promise;
        }
        return Promise.resolve(
          jsonResponse(
            historyResponse(true, [
              { ...historyEntry, ruleLabel: 'Current History Rule' },
            ])
          )
        );
      }
      return Promise.resolve(jsonResponse({ ...settingsResponse, canManage: true }));
    });
    vi.stubGlobal('fetch', fetchMock);

    await import('./dashboard');
    await waitFor(() => expect(document.querySelector('.shell')).not.toBeNull());

    buttonByText('Admin').click();
    await waitFor(() =>
      expect(document.querySelector('.settings-form input')).not.toBeNull()
    );

    document.querySelector<HTMLInputElement>('.settings-form input')!.value = 'id:t2_user';
    document.querySelector<HTMLButtonElement>('.settings-form button[type="button"]')!.click();
    await waitFor(() =>
      expect(document.querySelector('.content')?.textContent).toContain(
        'Current History Rule'
      )
    );

    historyA.resolve(
      jsonResponse(
        historyResponse(true, [
          { ...historyEntry, ruleLabel: 'Stale History Rule' },
        ])
      )
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(document.querySelector('.content')?.textContent).toContain(
      'Current History Rule'
    );
    expect(document.querySelector('.content')?.textContent).not.toContain(
      'Stale History Rule'
    );
  });

  it('submits a reversal with the required reason and refreshes History', async () => {
    devvitClient.mode = 'expanded';
    const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/bootstrap') {
        return Promise.resolve(jsonResponse(expandedBootstrap('history')));
      }
      if (url.startsWith('/api/history')) {
        return Promise.resolve(jsonResponse(historyResponse(true)));
      }
      if (url === '/api/reverse' && init?.method === 'POST') {
        return Promise.resolve(jsonResponse({ status: 'reversed', activeTotal: 0 }));
      }
      return Promise.resolve(jsonResponse(settingsResponse));
    });
    vi.stubGlobal('fetch', fetchMock);

    await import('./dashboard');
    await waitFor(() =>
      expect(document.querySelector('.entry-list')).not.toBeNull()
    );

    buttonByText('Reverse').click();
    const reason = document.querySelector<HTMLTextAreaElement>('dialog textarea');
    expect(reason).not.toBeNull();
    reason!.value = 'Moderator mistake';
    document
      .querySelector<HTMLFormElement>('dialog form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(
          ([url, init]) =>
            String(url) === '/api/reverse' &&
            JSON.parse(String((init as RequestInit).body)).reversalReason ===
              'Moderator mistake'
        )
      ).toBe(true)
    );
    await waitFor(() =>
      expect(document.querySelector('.notice')?.textContent).toBe(
        'Strike reversed.'
      )
    );
  });

  it('removes the open reversal dialog when History returns inline', async () => {
    devvitClient.mode = 'expanded';
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      switch (String(input)) {
        case '/api/bootstrap':
          return jsonResponse(expandedBootstrap('history'));
        case '/api/inline-profile-preview':
          return jsonResponse({ status: 'unavailable' });
        default:
          return jsonResponse(historyResponse(true));
      }
    });
    vi.stubGlobal('fetch', fetchMock);

    await import('./dashboard');
    await waitFor(() => buttonByText('Reverse'));
    buttonByText('Reverse').click();
    const dialog = document.querySelector<HTMLDialogElement>('dialog')!;
    expect(dialog.open).toBe(true);

    devvitClient.mode = 'inline';
    devvitClient.listeners[0]?.('inline');
    await waitFor(() => buttonByText('Open StrikeLedger'));
    expect(document.querySelector('dialog')).toBeNull();

    dialog.querySelector<HTMLTextAreaElement>('textarea')!.value = 'Stale reason';
    dialog.querySelector<HTMLFormElement>('form')!.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true })
    );
    await Promise.resolve();
    expect(
      fetchMock.mock.calls.some(([url]) => String(url) === '/api/reverse')
    ).toBe(false);
  });

  it.each(['success', 'failure'])(
    'keeps the latest reversal snapshot when an older History refresh returns %s',
    async (olderResult) => {
      devvitClient.mode = 'expanded';
      const entries = [historyEntry, { ...historyEntry, entryId: 'entry-2' }];
      const older = deferred<Response>();
      const newer = deferred<Response>();
      let historyRequests = 0;
      const fetchMock = vi.fn(
        async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          if (url === '/api/bootstrap') {
            return jsonResponse(expandedBootstrap('history'));
          }
          if (url === '/api/reverse') {
            const { entryId } = JSON.parse(String(init?.body)) as {
              entryId: string;
            };
            return jsonResponse({
              status: 'reversed',
              activeTotal: entryId === 'entry-1' ? 0 : 1,
            });
          }
          historyRequests += 1;
          if (historyRequests === 1) {
            return jsonResponse({
              ...historyResponse(true, entries),
              activeTotal: 2,
            });
          }
          return historyRequests === 2 ? older.promise : newer.promise;
        }
      );
      vi.stubGlobal('fetch', fetchMock);

      await import('./dashboard');
      await waitFor(() =>
        expect(document.querySelectorAll('tbody button')).toHaveLength(2)
      );
      const buttons =
        document.querySelectorAll<HTMLButtonElement>('tbody button');
      for (const [index, button] of [...buttons].reverse().entries()) {
        button.click();
        document.querySelector<HTMLTextAreaElement>('dialog textarea')!.value =
          'Moderator mistake';
        document
          .querySelector<HTMLFormElement>('dialog form')!
          .dispatchEvent(
            new Event('submit', { bubbles: true, cancelable: true })
          );
        await waitFor(() => expect(historyRequests).toBe(index + 2));
      }

      newer.resolve(
        jsonResponse({
          ...historyResponse(
            true,
            entries.map((entry) => ({ ...entry, status: 'reversed' }))
          ),
          activeTotal: 0,
        })
      );
      await waitFor(() =>
        expect(document.querySelector('.metric-value')?.textContent).toBe('0')
      );

      older.resolve(
        olderResult === 'success'
          ? jsonResponse(
              historyResponse(true, [
                entries[0]!,
                { ...entries[1]!, status: 'reversed' },
              ])
            )
          : jsonResponse({}, 503)
      );
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(document.querySelector('.metric-value')?.textContent).toBe('0');
      expect(document.querySelectorAll('tbody button')).toHaveLength(0);
      expect(document.querySelector('.content > .error')).toBeNull();
      expect(document.querySelector('.notice')?.textContent).toBe(
        'Strike reversed.'
      );
    }
  );

  it('keeps refreshed History visible when a concurrent reversal POST fails', async () => {
    devvitClient.mode = 'expanded';
    const older = deferred<Response>();
    const first = {
      ...historyEntry,
      status: 'reversed',
      canFinishReversalDelivery: true,
    };
    const second = { ...first, entryId: 'entry-2' };
    let historyRequests = 0;
    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/bootstrap') {
          return jsonResponse(expandedBootstrap('history'));
        }
        if (url === '/api/reverse') {
          const body = JSON.parse(String(init?.body)) as { entryId: string };
          return body.entryId === first.entryId
            ? older.promise
            : jsonResponse({ status: 'reversed', activeTotal: 0 });
        }
        historyRequests += 1;
        return jsonResponse(
          historyResponse(true, [
            first,
            historyRequests === 1
              ? second
              : {
                  ...second,
                  ruleLabel: 'Current History rule',
                  canFinishReversalDelivery: false,
                },
          ])
        );
      }
    );
    vi.stubGlobal('fetch', fetchMock);

    await import('./dashboard');
    await waitFor(() =>
      expect(document.querySelectorAll('tbody button')).toHaveLength(2)
    );
    const buttons = document.querySelectorAll<HTMLButtonElement>('tbody button');
    buttons[0]!.click();
    buttons[1]!.click();
    await waitFor(() =>
      expect(document.querySelector('.content')?.textContent).toContain(
        'Current History rule'
      )
    );

    older.resolve(jsonResponse({}, 503));
    await waitFor(() =>
      expect(document.querySelector('.content .error')?.textContent).toContain(
        'Reversal failed with 503.'
      )
    );
    expect(document.querySelector('.content')?.textContent).toContain(
      'Current History rule'
    );
    expect(document.querySelectorAll('tbody button')).toHaveLength(1);
    expect(document.querySelector('.content .notice')?.textContent).toContain(
      'Reversal delivery processed.'
    );
  });

  it.each(['Save admin changes', 'Save imported JSON'])(
    'locks both Admin save paths while %s is pending and restores the draft on failure',
    async (saveLabel) => {
      devvitClient.mode = 'expanded';
      const pending = deferred<Response>();
      const fetchMock = vi.fn(
        async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          if (url === '/api/bootstrap') {
            return jsonResponse(expandedBootstrap('settings'));
          }
          if (url === '/api/settings' && init?.method === 'POST') {
            return pending.promise;
          }
          return jsonResponse({ ...settingsResponse, canManage: true });
        }
      );
      vi.stubGlobal('fetch', fetchMock);

      await import('./dashboard');
      await waitFor(() => buttonByText('Add rule'));
      buttonByText('Add rule').click();
      const editor =
        document.querySelector<HTMLFormElement>('.settings-editor')!;
      const ruleLabel = editor.querySelector<HTMLInputElement>(
        '[data-rule-field="label"]'
      )!;
      ruleLabel.value = 'Draft rule';
      const jsonDraft = editor.querySelector<HTMLTextAreaElement>(
        '.config-json-editor'
      )!;
      const jsonValue = JSON.stringify({
        schemaVersion: 1,
        rules: [{ id: 'rule-1', label: 'Draft rule', enabled: true }],
      });
      jsonDraft.value = jsonValue;
      const manualSave = buttonByText('Save admin changes');
      const jsonSave = buttonByText('Save imported JSON');

      buttonByText(saveLabel).click();

      for (const element of [
        ruleLabel,
        jsonDraft,
        manualSave,
        jsonSave,
        buttonByText('Add rule'),
      ]) {
        expect(element.matches(':disabled')).toBe(true);
      }
      expect(buttonByText('History').matches(':disabled')).toBe(false);
      manualSave.click();
      jsonSave.click();
      editor.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true })
      );
      expect(
        fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')
      ).toHaveLength(1);

      pending.resolve(
        jsonResponse({ status: 'conflict', currentRevision: 2 }, 409)
      );
      await waitFor(() => expect(manualSave.matches(':disabled')).toBe(false));

      expect(jsonSave.matches(':disabled')).toBe(false);
      expect(buttonByText('Remove').matches(':disabled')).toBe(true);
      expect(ruleLabel.matches(':disabled')).toBe(false);
      expect(ruleLabel.value).toBe('Draft rule');
      expect(jsonDraft.value).toBe(jsonValue);
      expect(editor.textContent).toContain(
        'Settings changed. Current revision: 2.'
      );
    }
  );

  it('keeps the Admin editor open when a save conflicts', async () => {
    devvitClient.mode = 'expanded';
    const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/bootstrap') {
        return Promise.resolve(jsonResponse(expandedBootstrap('settings')));
      }
      if (url === '/api/settings' && init?.method === 'POST') {
        return Promise.resolve(
          jsonResponse({ status: 'conflict', currentRevision: 2 }, 409)
        );
      }
      return Promise.resolve(jsonResponse({ ...settingsResponse, canManage: true }));
    });
    vi.stubGlobal('fetch', fetchMock);

    await import('./dashboard');
    await waitFor(() => expect(() => buttonByText('Save admin changes')).not.toThrow());

    buttonByText('Save admin changes').click();
    await waitFor(() =>
      expect(document.body.textContent).toContain('Settings changed. Current revision: 2.')
    );
    expect(document.querySelector('.settings-editor')).not.toBeNull();
  });

  it('shows server validation issues when an Admin save is invalid', async () => {
    devvitClient.mode = 'expanded';
    const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/bootstrap') {
        return Promise.resolve(jsonResponse(expandedBootstrap('settings')));
      }
      if (url === '/api/settings' && init?.method === 'POST') {
        return Promise.resolve(
          jsonResponse(
            {
              status: 'invalid',
              issues: [{ path: 'rules[0].id', message: 'must be unique' }],
            },
            400
          )
        );
      }
      return Promise.resolve(jsonResponse({ ...settingsResponse, canManage: true }));
    });
    vi.stubGlobal('fetch', fetchMock);

    await import('./dashboard');
    await waitFor(() => expect(() => buttonByText('Save admin changes')).not.toThrow());

    buttonByText('Add rule').click();
    const ruleLabel = document.querySelector<HTMLInputElement>('[data-rule-field="label"]')!;
    ruleLabel.value = 'Unsaved rule';
    buttonByText('Save admin changes').click();
    await waitFor(() =>
      expect(document.body.textContent).toContain('rules[0].id: must be unique')
    );
    expect(document.querySelector('[data-rule-field="label"]')).toBe(ruleLabel);
    expect(ruleLabel.value).toBe('Unsaved rule');
  });

  it('does not let a stale settings-save rejection replace History', async () => {
    devvitClient.mode = 'expanded';
    const save = deferred<Response>();
    const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/bootstrap') {
        return Promise.resolve(jsonResponse(expandedBootstrap('settings')));
      }
      if (url === '/api/settings' && init?.method === 'POST') {
        return save.promise;
      }
      return Promise.resolve(jsonResponse({ ...settingsResponse, canManage: true }));
    });
    vi.stubGlobal('fetch', fetchMock);

    await import('./dashboard');
    await waitFor(() => expect(() => buttonByText('Save admin changes')).not.toThrow());

    buttonByText('Save admin changes').click();
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(
          ([url, init]) =>
            String(url) === '/api/settings' &&
            (init as RequestInit).method === 'POST'
        )
      ).toBe(true)
    );

    buttonByText('History').click();
    await waitFor(() =>
      expect(document.querySelector('.content')?.textContent).toContain(
        'No selected author'
      )
    );

    save.reject(new Error('Settings save unavailable.'));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(document.querySelector('.content')?.textContent).toContain(
      'No selected author'
    );
    expect(document.querySelector('.content > .error')).toBeNull();
  });

  it('does not let a stale settings-save rejection replace a newer Admin view', async () => {
    devvitClient.mode = 'expanded';
    const save = deferred<Response>();
    const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/bootstrap') {
        return Promise.resolve(jsonResponse(expandedBootstrap('settings')));
      }
      if (url === '/api/settings' && init?.method === 'POST') {
        return save.promise;
      }
      return Promise.resolve(jsonResponse({ ...settingsResponse, canManage: true }));
    });
    vi.stubGlobal('fetch', fetchMock);

    await import('./dashboard');
    await waitFor(() => expect(() => buttonByText('Save admin changes')).not.toThrow());

    buttonByText('Save admin changes').click();
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(
          ([url, init]) =>
            String(url) === '/api/settings' &&
            (init as RequestInit).method === 'POST'
        )
      ).toBe(true)
    );

    buttonByText('History').click();
    await waitFor(() =>
      expect(document.querySelector('.content')?.textContent).toContain(
        'No selected author'
      )
    );
    buttonByText('Admin').click();
    await waitFor(() => expect(() => buttonByText('Save admin changes')).not.toThrow());

    save.reject(new Error('Settings save unavailable.'));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(document.querySelector('.content')?.textContent).toContain('Admin');
    expect(document.querySelector('.content > .error')).toBeNull();
  });

  it('saves Rules JSON using the revision loaded by Admin', async () => {
    devvitClient.mode = 'expanded';
    const importedConfig = {
      schemaVersion: 1,
      revision: 7,
      rules: [{ id: 'rule-7', label: 'Imported rule', enabled: true }],
    };
    const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/bootstrap') {
        return Promise.resolve(jsonResponse(expandedBootstrap('settings')));
      }
      if (url === '/api/settings' && init?.method === 'POST') {
        return Promise.resolve(
          jsonResponse({
            status: 'saved',
            config: { ...settingsResponse.config, ...importedConfig, revision: 2 },
          })
        );
      }
      return Promise.resolve(jsonResponse({ ...settingsResponse, canManage: true }));
    });
    vi.stubGlobal('fetch', fetchMock);

    await import('./dashboard');
    await waitFor(() =>
      expect(document.querySelector('.config-json-editor')).not.toBeNull()
    );

    const editor = document.querySelector<HTMLTextAreaElement>('.config-json-editor')!;
    editor.value = JSON.stringify(importedConfig);
    buttonByText('Save imported JSON').click();

    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(
          ([url, init]) =>
            String(url) === '/api/settings' &&
            (init as RequestInit).method === 'POST' &&
            JSON.parse(String((init as RequestInit).body)).revision === 1 &&
            JSON.parse(String((init as RequestInit).body)).config.revision === 1 &&
            JSON.parse(String((init as RequestInit).body)).config.rules[0].id ===
              'rule-7'
        )
      ).toBe(true)
    );
  });

  it('opens History for the user selected in Admin', async () => {
    devvitClient.mode = 'expanded';
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === '/api/bootstrap') {
        return jsonResponse(expandedBootstrap('settings'));
      }
      if (url.startsWith('/api/history')) {
        return jsonResponse(historyResponse(false));
      }
      return jsonResponse({ ...settingsResponse, canManage: true });
    });
    vi.stubGlobal('fetch', fetchMock);

    await import('./dashboard');
    await waitFor(() => buttonByText('Recalculate'));
    const form = buttonByText('Recalculate').closest('form')!;
    const input = form.querySelector<HTMLInputElement>('input')!;
    const history = form.querySelector<HTMLButtonElement>(
      'button[type="button"]'
    )!;

    history.click();
    expect(form.textContent).toContain('User is required.');
    input.value = ' id:t2_user ';
    history.click();

    await waitFor(() =>
      expect(document.querySelector('.entry-list')).not.toBeNull()
    );
    expect(
      fetchMock.mock.calls
        .map(([url]) => String(url))
        .filter((url) => url.startsWith('/api/history'))
    ).toEqual(['/api/history?offset=0&userKey=id%3At2_user']);
    expect(
      document.querySelector('.tab[aria-selected="true"]')?.textContent
    ).toBe('History');
  });

  it('recalculates a user total from the Admin lookup form', async () => {
    devvitClient.mode = 'expanded';
    const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/bootstrap') {
        return Promise.resolve(jsonResponse(expandedBootstrap('settings')));
      }
      if (url === '/api/recalculate-user-total' && init?.method === 'POST') {
        return Promise.resolve(jsonResponse({ userKey: 'id:t2_user', activeTotal: 4 }));
      }
      return Promise.resolve(jsonResponse({ ...settingsResponse, canManage: true }));
    });
    vi.stubGlobal('fetch', fetchMock);

    await import('./dashboard');
    await waitFor(() => expect(() => buttonByText('Recalculate')).not.toThrow());

    buttonByText('Add rule').click();
    const ruleLabel = document.querySelector<HTMLInputElement>('[data-rule-field="label"]')!;
    ruleLabel.value = 'Unsaved rule';
    buttonByText('Recalculate').click();
    expect(document.body.textContent).toContain('User is required.');
    expect(document.querySelector('[data-rule-field="label"]')).toBe(ruleLabel);
    document.querySelector<HTMLInputElement>('.settings-form input')!.value = 'id:t2_user';
    buttonByText('Recalculate').click();

    await waitFor(() =>
      expect(document.body.textContent).toContain('id:t2_user: active total 4.')
    );
    expect(document.querySelector('[data-rule-field="label"]')).toBe(ruleLabel);
    expect(
      fetchMock.mock.calls.some(
        ([url, init]) =>
          String(url) === '/api/recalculate-user-total' &&
          JSON.parse(String((init as RequestInit).body)).userKey === 'id:t2_user'
      )
    ).toBe(true);
  });

  it('keeps cleanup and audit results visible together without resetting the Admin draft', async () => {
    devvitClient.mode = 'expanded';
    const audit = deferred<Response>();
    const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/bootstrap') {
        return Promise.resolve(jsonResponse(expandedBootstrap('settings')));
      }
      if (url === '/api/cleanup-ledger' && init?.method === 'POST') {
        return Promise.resolve(
          jsonResponse({ scanned: 5, deleted: 2, retentionDays: 90, maxEntries: 100 })
        );
      }
      if (url === '/api/settings/audit') {
        return audit.promise;
      }
      return Promise.resolve(jsonResponse({ ...settingsResponse, canManage: true }));
    });
    vi.stubGlobal('fetch', fetchMock);

    await import('./dashboard');
    await waitFor(() => expect(() => buttonByText('Run cleanup')).not.toThrow());

    const editor = document.querySelector<HTMLTextAreaElement>('.config-json-editor')!;
    editor.value = 'Unsaved JSON draft';
    buttonByText('Load audit').click();
    buttonByText('Run cleanup').click();
    await waitFor(() =>
      expect(document.body.textContent).toContain('Cleanup scanned 5, deleted 2.')
    );
    audit.resolve(jsonResponse({ records: [] }));
    await waitFor(() =>
      expect(document.body.textContent).toContain('No settings audit records.')
    );
    expect(document.body.textContent).toContain('Cleanup scanned 5, deleted 2.');
    expect(document.querySelector('.config-json-editor')).toBe(editor);
    expect(editor.value).toBe('Unsaved JSON draft');
  });

  it('loads settings audit records for read-only moderators', async () => {
    devvitClient.mode = 'expanded';
    const fetchMock = vi.fn((input: string | URL | Request) => {
      const url = String(input);
      if (url === '/api/bootstrap') {
        return Promise.resolve(jsonResponse(expandedBootstrap('settings')));
      }
      if (url === '/api/settings/audit') {
        return Promise.resolve(
          jsonResponse({
            records: [
              {
                moderatorUsername: 'mod-a',
                timestampMs: 0,
                changedFields: ['rules'],
                beforeHash: 'beforehash123456',
                afterHash: 'afterhash123456',
              },
            ],
          })
        );
      }
      return Promise.resolve(jsonResponse(settingsResponse));
    });
    vi.stubGlobal('fetch', fetchMock);

    await import('./dashboard');
    await waitFor(() => expect(() => buttonByText('Load audit')).not.toThrow());
    expect(document.body.textContent).not.toContain('Run cleanup');
    expect(document.querySelector('.settings-editor')).toBeNull();

    buttonByText('Load audit').click();
    await waitFor(() =>
      expect(document.body.textContent).toContain('u/mod-a')
    );
    expect(document.body.textContent).toContain('rules');
  });
});
