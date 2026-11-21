import type { ViewContext } from './dashboardRequests';

export const create = <K extends keyof HTMLElementTagNameMap>(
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

export const formatDate = (value: number): string =>
  new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(value));

export const renderToolbar = (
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

export const renderMetrics = (
  items: Array<[string, string | number]>
): HTMLElement => {
  const metrics = create('section', 'metrics');
  for (const [label, value] of items) {
    metrics.append(metric(label, value));
  }
  return metrics;
};

export const settingsSection = (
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

export const formatCompactDate = (value: number): string =>
  new Intl.DateTimeFormat(undefined, {
    dateStyle: 'short',
  }).format(new Date(value));

export const formatTargetUser = (context: ViewContext): string =>
  context.authorName
    ? `u/${context.authorName}`
    : (context.userKey ??
      `${context.targetKind ?? 'target'} ${context.targetId ?? ''}`.trim());

export const titleCase = (value: string): string =>
  value.slice(0, 1).toUpperCase() + value.slice(1);
