export type AppRoute =
  | 'home'
  | 'library'
  | 'create'
  | 'video'
  | 'avatar'
  | 'ugc'
  | 'progress'
  | 'studio'
  | 'credits'
  | 'settings'
  | 'help'
  | 'admin';

export const ADMIN_TABS = [
  'overview',
  'users',
  'payments',
  'pricing',
  'recipes',
  'styles',
  'voices',
  'jobs',
  'reports',
  'settings',
  'audit',
] as const;

export type AdminTab = (typeof ADMIN_TABS)[number];

const ADMIN_TAB_SET = new Set<string>(ADMIN_TABS);

export function isAdminTab(val: string | null | undefined): val is AdminTab {
  return typeof val === 'string' && ADMIN_TAB_SET.has(val);
}

export interface ParsedRoute {
  route: AppRoute;
  adminTab: AdminTab | null;
  projectId: string | null;
  draftId: string | null;
  step: number | null;
  returnTo: string | null;
}

export function parseLocationToRoute(
  pathname: string = window.location.pathname,
  search: string = window.location.search,
): ParsedRoute {
  const params = new URLSearchParams(search);
  const returnTo = params.get('returnTo');
  const queryId = params.get('id');
  const draftId = params.get('draft')?.trim() || null;
  const rawStep = params.get('step');
  const step = rawStep ? Math.max(1, Math.min(5, Number(rawStep) || 1)) : null;

  const clean = pathname.replace(/\/+$/, '') || '/';

  if (clean === '/' || clean === '/home') {
    return { route: 'home', adminTab: null, projectId: null, draftId: null, step: null, returnTo };
  }
  if (clean === '/library') {
    return { route: 'library', adminTab: null, projectId: null, draftId: null, step: null, returnTo };
  }
  if (clean === '/create') {
    return { route: 'create', adminTab: null, projectId: null, draftId, step, returnTo };
  }
  if (clean === '/video' || clean === '/videos') {
    return { route: 'video', adminTab: null, projectId: null, draftId, step: null, returnTo };
  }
  if (clean === '/avatar' || clean === '/talking-avatar') {
    return { route: 'avatar', adminTab: null, projectId: null, draftId, step: null, returnTo };
  }
  if (clean === '/ugc' || clean === '/ugc-ads') {
    return { route: 'ugc', adminTab: null, projectId: queryId || null, draftId, step: null, returnTo };
  }
  if (clean === '/credits' || clean === '/billing') {
    return { route: 'credits', adminTab: null, projectId: null, draftId: null, step: null, returnTo };
  }
  if (clean === '/settings') {
    return { route: 'settings', adminTab: null, projectId: null, draftId: null, step: null, returnTo };
  }
  if (clean === '/help') {
    return { route: 'help', adminTab: null, projectId: null, draftId: null, step: null, returnTo };
  }
  if (clean === '/admin') {
    return { route: 'admin', adminTab: 'overview', projectId: null, draftId: null, step: null, returnTo };
  }
  if (clean.startsWith('/admin/')) {
    const rawSegment = clean.slice('/admin/'.length).split('/')[0] ?? '';
    let decoded = rawSegment;
    try {
      decoded = decodeURIComponent(rawSegment);
    } catch {
      decoded = rawSegment;
    }
    return {
      route: 'admin',
      adminTab: isAdminTab(decoded) ? decoded : 'overview',
      projectId: null,
      draftId: null,
      step: null,
      returnTo,
    };
  }

  const ugcMatch = clean.match(/^\/ugc\/([^/]+)$/);
  if (ugcMatch) {
    return {
      route: 'ugc',
      adminTab: null,
      projectId: decodeURIComponent(ugcMatch[1]),
      draftId,
      step: null,
      returnTo,
    };
  }

  const progressMatch = clean.match(/^\/projects\/([^/]+)\/progress$/);
  if (progressMatch) {
    return {
      route: 'progress',
      adminTab: null,
      projectId: decodeURIComponent(progressMatch[1]),
      draftId: null,
      step: null,
      returnTo,
    };
  }

  const studioMatch = clean.match(/^\/projects\/([^/]+)$/);
  if (studioMatch) {
    return {
      route: 'studio',
      adminTab: null,
      projectId: decodeURIComponent(studioMatch[1]),
      draftId: null,
      step: null,
      returnTo,
    };
  }

  return { route: 'home', adminTab: null, projectId: null, draftId: null, step: null, returnTo };
}

export function buildUrlForRoute(input: {
  route: AppRoute;
  adminTab?: AdminTab | null;
  projectId?: string | null;
  draftId?: string | null;
  step?: number | null;
  returnTo?: string | null;
}): string {
  let pathname = '/';
  switch (input.route) {
    case 'home':
      pathname = '/';
      break;
    case 'library':
      pathname = '/library';
      break;
    case 'create':
      pathname = '/create';
      break;
    case 'video':
      pathname = '/video';
      break;
    case 'avatar':
      pathname = '/avatar';
      break;
    case 'ugc':
      pathname = '/ugc';
      break;
    case 'credits':
      pathname = '/credits';
      break;
    case 'settings':
      pathname = '/settings';
      break;
    case 'help':
      pathname = '/help';
      break;
    case 'admin': {
      const tab = input.adminTab && isAdminTab(input.adminTab) ? input.adminTab : 'overview';
      pathname = `/admin/${tab}`;
      break;
    }
    case 'progress':
      pathname = input.projectId ? `/projects/${encodeURIComponent(input.projectId)}/progress` : '/library';
      break;
    case 'studio':
      pathname = input.projectId ? `/projects/${encodeURIComponent(input.projectId)}` : '/library';
      break;
  }

  const params = new URLSearchParams();
  if (
    input.draftId &&
    (input.route === 'create' ||
      input.route === 'video' ||
      input.route === 'avatar' ||
      input.route === 'ugc')
  ) {
    params.set('draft', input.draftId);
  }
  if (input.route === 'create' && input.step && input.step >= 1 && input.step <= 5) {
    params.set('step', String(input.step));
  }
  if (input.route === 'ugc' && input.projectId) {
    params.set('id', input.projectId);
  }
  if (input.returnTo) {
    params.set('returnTo', input.returnTo);
  }
  const qs = params.toString();
  return qs ? `${pathname}?${qs}` : pathname;
}

export function syncBrowserUrl(
  input: {
    route: AppRoute;
    adminTab?: AdminTab | null;
    projectId?: string | null;
    draftId?: string | null;
    step?: number | null;
    returnTo?: string | null;
  },
  mode: 'push' | 'replace' = 'push',
) {
  const nextUrl = buildUrlForRoute(input);
  const currentUrl = `${window.location.pathname}${window.location.search}`;
  if (nextUrl === currentUrl) return;
  try {
    if (mode === 'replace') {
      window.history.replaceState(null, '', nextUrl);
    } else {
      window.history.pushState(null, '', nextUrl);
    }
  } catch {
    // History API may be restricted in sandboxed frames
  }
}
