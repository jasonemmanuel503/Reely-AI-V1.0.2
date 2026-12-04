import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ADMIN_TABS,
  buildUrlForRoute,
  isAdminTab,
  parseLocationToRoute,
} from '../../lib/router.ts';

test('admin routes parse /admin, /admin/:tab, and fall back to overview on unknown tabs', () => {
  assert.equal(ADMIN_TABS.length, 11);

  assert.deepEqual(parseLocationToRoute('/admin', ''), {
    route: 'admin',
    adminTab: 'overview',
    projectId: null,
    draftId: null,
    step: null,
    returnTo: null,
  });

  assert.deepEqual(parseLocationToRoute('/admin/', ''), {
    route: 'admin',
    adminTab: 'overview',
    projectId: null,
    draftId: null,
    step: null,
    returnTo: null,
  });

  for (const tab of ADMIN_TABS) {
    assert.equal(isAdminTab(tab), true);
    const parsed = parseLocationToRoute(`/admin/${tab}`, '');
    assert.equal(parsed.route, 'admin');
    assert.equal(parsed.adminTab, tab);
    assert.equal(buildUrlForRoute({ route: 'admin', adminTab: tab }), `/admin/${tab}`);
  }

  assert.equal(isAdminTab('unknown-tab'), false);
  assert.equal(isAdminTab(null), false);

  assert.deepEqual(parseLocationToRoute('/admin/not-a-real-tab', ''), {
    route: 'admin',
    adminTab: 'overview',
    projectId: null,
    draftId: null,
    step: null,
    returnTo: null,
  });

  assert.equal(buildUrlForRoute({ route: 'admin' }), '/admin/overview');
  assert.equal(buildUrlForRoute({ route: 'admin', adminTab: null }), '/admin/overview');
});

test('non-admin routes return adminTab: null and preserve existing route patterns', () => {
  assert.equal(parseLocationToRoute('/', '').adminTab, null);
  assert.equal(parseLocationToRoute('/create', '?step=3').step, 3);
  assert.equal(parseLocationToRoute('/create', '?step=3').adminTab, null);
  assert.equal(parseLocationToRoute('/create', '?draft=d_1&step=3').draftId, 'd_1');
  assert.equal(parseLocationToRoute('/video', '?draft=d_v1').draftId, 'd_v1');
  assert.equal(parseLocationToRoute('/avatar', '?draft=d_a1').draftId, 'd_a1');
  assert.equal(parseLocationToRoute('/ugc', '?draft=d_u1').draftId, 'd_u1');
  assert.equal(
    buildUrlForRoute({ route: 'create', draftId: 'd_1', step: 3 }),
    '/create?draft=d_1&step=3',
  );
  assert.equal(buildUrlForRoute({ route: 'video', draftId: 'd_v1' }), '/video?draft=d_v1');
  assert.equal(parseLocationToRoute('/ugc/ad_123', '').projectId, 'ad_123');
  assert.equal(parseLocationToRoute('/projects/proj_1/progress', '').route, 'progress');
  assert.equal(parseLocationToRoute('/projects/proj_1', '').route, 'studio');
});
