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

export interface ParsedRoute {
  route: AppRoute;
  projectId: string | null;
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
  const rawStep = params.get('step');
  const step = rawStep ? Math.max(1, Math.min(5, Number(rawStep) || 1)) : null;

  const clean = pathname.replace(/\/+$/, '') || '/';

  if (clean === '/' || clean === '/home') {
    return { route: 'home', projectId: null, step: null, returnTo };
  }
  if (clean === '/library') {
    return { route: 'library', projectId: null, step: null, returnTo };
  }
  if (clean === '/create') {
    return { route: 'create', projectId: null, step, returnTo };
  }
  if (clean === '/video' || clean === '/videos') {
    return { route: 'video', projectId: null, step: null, returnTo };
  }
  if (clean === '/avatar' || clean === '/talking-avatar') {
    return { route: 'avatar', projectId: null, step: null, returnTo };
  }
  if (clean === '/ugc' || clean === '/ugc-ads') {
    return { route: 'ugc', projectId: queryId || null, step: null, returnTo };
  }
  if (clean === '/credits' || clean === '/billing') {
    return { route: 'credits', projectId: null, step: null, returnTo };
  }
  if (clean === '/settings') {
    return { route: 'settings', projectId: null, step: null, returnTo };
  }
  if (clean === '/help') {
    return { route: 'help', projectId: null, step: null, returnTo };
  }
  if (clean === '/admin') {
    return { route: 'admin', projectId: null, step: null, returnTo };
  }

  const ugcMatch = clean.match(/^\/ugc\/([^/]+)$/);
  if (ugcMatch) {
    return { route: 'ugc', projectId: decodeURIComponent(ugcMatch[1]), step: null, returnTo };
  }

  const progressMatch = clean.match(/^\/projects\/([^/]+)\/progress$/);
  if (progressMatch) {
    return { route: 'progress', projectId: decodeURIComponent(progressMatch[1]), step: null, returnTo };
  }

  const studioMatch = clean.match(/^\/projects\/([^/]+)$/);
  if (studioMatch) {
    return { route: 'studio', projectId: decodeURIComponent(studioMatch[1]), step: null, returnTo };
  }

  return { route: 'home', projectId: null, step: null, returnTo };
}

export function buildUrlForRoute(input: {
  route: AppRoute;
  projectId?: string | null;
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
    case 'admin':
      pathname = '/admin';
      break;
    case 'progress':
      pathname = input.projectId ? `/projects/${encodeURIComponent(input.projectId)}/progress` : '/library';
      break;
    case 'studio':
      pathname = input.projectId ? `/projects/${encodeURIComponent(input.projectId)}` : '/library';
      break;
  }

  const params = new URLSearchParams();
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
    projectId?: string | null;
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
