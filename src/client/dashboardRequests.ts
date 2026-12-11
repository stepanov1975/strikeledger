export type DashboardUserLookup = {
  keyField: 'userKey' | 'username';
  value: string;
};

export type ViewContext = {
  subredditName: string;
  userKey?: string;
  targetId?: string;
  targetKind?: 'post' | 'comment';
  authorName?: string;
};

export const fetchJson = async <T>(url: string): Promise<T> => {
  const response = await fetch(url, {
    headers: { Accept: 'application/json' },
  });

  if (!response.ok) {
    if (response.status === 404 && url.startsWith('/api/bootstrap?contextToken=')) {
      throw new Error('This selection expired. Reopen History or Profile from the post or comment.');
    }
    throw new Error(`Request failed with ${response.status}.`);
  }

  return response.json() as Promise<T>;
};
