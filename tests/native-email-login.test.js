'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createLink } = require('../cloudfunctions/secondhand-email-link/link');

function loadEntry(relative, context) {
  let instance;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', relative), 'utf8'), {
    ...context, Page: page => { instance = page; }, App: app => { instance = app; }
  });
  instance.setData = patch => Object.assign(instance.data, patch);
  return instance;
}

function device() {
  const storage = new Map([['userSessionDisabled', true]]);
  const seen = [], routes = [], saved = [];
  const fixture = {
    uid: 'legacy-A', code: '123456', boundEmail: 'owner@example.invalid', redeemed: false,
    profile: { nickName: 'Existing', avatarUrl: 'cloud://original', phoneBound: true, identityConfirmed: true, accountStatus: 'active', policiesAccepted: true }
  };
  const wx = {
    getStorageSync: key => storage.get(key), removeStorageSync: key => storage.delete(key),
    setStorageSync: (key, value) => storage.set(key, value),
    setNavigationBarTitle() {},
    navigateTo: ({ url }) => routes.push(url), switchTab: ({ url }) => routes.push(url), reLaunch: ({ url }) => routes.push(url),
    request() { assert.fail('Native binding must not use ordinary HTTP'); },
    cloud: { async callFunction({ name, data }) {
      assert.equal(name, 'secondhand-email-link');
      if (data.action === 'prepareWechat') return { result: { ok: true, data: { environmentId: 'cloud1-d9glh048lb56b8a00', publishableKey: 'fixture' } } };
      if (data.action === 'verifyWechat') return { result: { ok: true, data: { userId: fixture.uid, emailLinked: true } } };
      seen.push(data.action);
      assert.equal(data.nativeAccessToken, 'private-' + fixture.uid);
      let response = { userId: fixture.uid }, error;
      if (data.action === 'emailLoginBegin') response.attempt = 'otp-' + fixture.uid;
      else if (data.action === 'emailLoginFinish') {
        if (data.email !== fixture.boundEmail || data.attempt !== 'otp-' + fixture.uid || data.code !== fixture.code) error = '验证码或账号不匹配';
        else if (fixture.redeemed) error = '验证码已使用';
        else { fixture.redeemed = true; response.emailLoginVerified = true; }
      } else throw new Error('Unexpected action ' + data.action);
      if (fixture.otherReceipt) response.userId = 'other-account';
      return { result: error ? { ok: false, error: { code: 'INVALID_CODE', message: error } } : { ok: true, data: response } };
    } }
  };
  const sdk = {
    platform: { runtime: 'wx_mp', adapter: {} }, useDefaultAdapter() {}, useAdapters() {},
    init: options => {
      assert.equal(options.useWxCloud, true);
      return {
        cache: { removeStore() {} }, auth: () => ({
          async signInWithOpenId({ useWxCloud }) {
            assert.equal(useWxCloud, true);
            return { data: { session: { sub: fixture.uid, access_token: fixture.sdkAccess || 'private-' + fixture.uid } } };
          }
        })
      };
    }
  };
  const transport = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../utils/native-wechat-account.js'), 'utf8'), {
    wx, module: transport, require: () => sdk
  });
  const userCloud = {
    isSignedIn: u => Boolean(u?.cloudSynced && u?.identityConfirmed && u?.phoneBound && u?.nickName && u?.avatarUrl),
    hasAcceptedPolicies: u => u?.policiesAccepted === true,
    getDashboard: async () => { if (fixture.profileFailure) throw new Error('资料服务暂不可用'); return { profile: fixture.profile }; },
    getProfile: async () => fixture.profile, getErrorMessage: e => e.message
  };
  const app = { acceptCloudProfile(p, force) {
    assert.equal(force, true);
    saved.push(p); storage.set('userInfo', { ...p, cloudSynced: true }); return storage.get('userInfo');
  } };
  const ctx = { wx, getApp: () => app, require: name => {
    if (name.endsWith('auth-policy')) return { INTERNAL_TEST_MODE: true };
    if (name.endsWith('native-wechat-account')) return transport.exports;
    return userCloud;
  } };
  const auth = () => loadEntry('pages/auth/index.js', ctx);
  const mail = loadEntry('pages/mine/email-link/index.js', ctx);
  mail.onLoad({ mode: 'login' });
  return { auth, mail, fixture, seen, storage, routes, saved, wx, userCloud };
}

async function enter(d) {
  const auth = d.auth();
  auth.onLoad();
  assert.equal(auth.data.step, 'methods');
  auth.onEmailLogin();
  assert.equal(d.routes.at(-1), '/pages/mine/email-link/index?mode=login');
  d.mail.onShow(); await d.mail.open();
  d.mail.data.email = d.fixture.boundEmail;
  await d.mail.send();
  assert.ok(d.mail.data.attempt);
}

test('signed-out native entry can use the bound mailbox and return after checking mail', async () => {
  const d = device();
  await enter(d);
  d.mail.onHide();
  assert.equal(d.mail._access, ''); assert.equal(d.mail.data.email, '');
  await d.mail.onShow();
  assert.equal(d.mail.data.attempt, 'otp-legacy-A'); assert.equal(d.mail.data.email, d.fixture.boundEmail);
  d.mail.data.code = d.fixture.code;
  await d.mail.finish();
  assert.deepEqual(d.seen, ['emailLoginBegin','emailLoginFinish']);
  assert.equal(d.saved.length, 1); assert.equal(d.storage.has('userSessionDisabled'), false);
  assert.equal(d.routes.at(-1), '/pages/auth/index');
  await d.auth().onLoad();
  assert.equal(d.routes.at(-1), '/pages/index/index');
  assert.ok(!JSON.stringify([...d.storage.values()]).includes('private-'));
});

test('native mailbox flow authenticates through createLink and reads the existing WeChat dashboard', async () => {
  const d = device();
  const { uid, boundEmail, code, profile } = d.fixture;
  d.fixture.sdkAccess = 'wechat-session';
  const caller = { appId: 'wx-original-app', openId: 'historical-openid' };
  const historicalProfiles = new Map([[caller.openId, profile]]);
  const identity = { sub: uid, email: boundEmail, email_verified: true,
    providers: [{ id: caller.appId, provider_user_id: caller.openId }] };
  const actions = [], challenges = new Map();
  const handle = createLink({ originalAppId: caller.appId, emailDeliveryEnabled: true, publishableKey: 'fixture',
    environmentId: 'cloud1-d9glh048lb56b8a00',
    store: {
      hasOriginal: id => historicalProfiles.has(id),
      change(keys, perform) {
        const writes = new Map();
        const result = perform(keys.map(key => challenges.get(key)), (key, value) => writes.set(key, value));
        for (const [key, value] of writes) {
          if (value === null) challenges.delete(key);
          else challenges.set(key, value);
        }
        return result;
      }
    },
    auth: {
      me(token) {
        assert.ok(['wechat-session', 'mail-session'].includes(token));
        return identity;
      },
      sendLogin(subject, email) {
        assert.deepEqual([subject, email], [uid, boundEmail]);
        return { verification_id: 'mail-challenge' };
      },
      verify(subject, challenge, value) {
        assert.deepEqual([subject, challenge, value], [uid, 'mail-challenge', code]);
        return { verification_token: 'mail-proof' };
      },
      signIn(subject, proof) {
        assert.deepEqual([subject, proof], [uid, 'mail-proof']);
        return { sub: uid, access_token: 'mail-session' };
      }
    }
  });

  // Exercise the production dashboard client. Only its external WeChat transport is replaced.
  const userModule = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../utils/user-cloud.js'), 'utf8'), {
    wx: d.wx, module: userModule, require: () => ({ INTERNAL_TEST_MODE: true })
  });
  Object.assign(d.userCloud, userModule.exports);
  d.wx.cloud.uploadFile = () => assert.fail('Login must only read the historical profile');
  d.wx.cloud.callFunction = async ({ name, data }) => {
    actions.push(data.action);
    if (name === 'user-api') {
      assert.equal(data.action, 'dashboard');
      return { result: { ok: true, profile: historicalProfiles.get(caller.openId) } };
    }
    assert.equal(name, 'secondhand-email-link');
    return { result: { ok: true, data: await handle(data, caller) } };
  };

  await enter(d);
  assert.equal(challenges.size, 1);
  assert.equal(d.saved.length, 0);
  d.mail.data.code = code;
  await d.mail.finish();
  assert.equal(d.mail.data.error, '');
  assert.deepEqual(actions, ['prepareWechat', 'verifyWechat', 'emailLoginBegin', 'emailLoginFinish', 'dashboard']);
  assert.equal(challenges.size, 0);
  assert.equal(d.saved.length, 1);
  assert.equal(d.saved[0], historicalProfiles.get(caller.openId));
  assert.equal(d.storage.has('userSessionDisabled'), false);
  assert.equal(d.routes.at(-1), '/pages/auth/index');
});

test('wrong OTP, a changed subject and a different receipt keep native session signed out', async () => {
  const d = device();
  await enter(d);
  d.mail.data.code = '999999'; await d.mail.finish();
  assert.match(d.mail.data.error, /不匹配/); assert.equal(d.saved.length, 0);
  d.mail.onHide(); d.fixture.uid = 'legacy-B'; await d.mail.onShow();
  assert.equal(d.mail.data.email, ''); assert.equal(d.mail.data.attempt, '');
  d.mail.data.email = d.fixture.boundEmail; await d.mail.send();
  d.fixture.otherReceipt = true; d.mail.data.code = d.fixture.code; await d.mail.finish();
  assert.equal(d.saved.length, 0); assert.equal(d.storage.get('userSessionDisabled'), true);
  assert.match(d.mail.data.error, /已变更/);
});

test('a verified OTP cannot bypass a ban, incomplete legacy profile, or policy consent', async () => {
  for (const patch of [{ accountStatus: 'banned' }, { identityConfirmed: false }, { policiesAccepted: false }]) {
    const d = device(); Object.assign(d.fixture.profile, patch);
    await enter(d); d.mail.data.code = d.fixture.code; await d.mail.finish();
    if ('policiesAccepted' in patch) {
      const auth = d.auth(); await auth.onLoad(); assert.equal(auth.data.step, 'consent');
    } else {
      assert.equal(d.saved.length, 0); assert.equal(d.storage.get('userSessionDisabled'), true);
      assert.equal(d.routes.at(-1), '/pages/mine/email-link/index?mode=login');
    }
    assert.ok(!d.routes.includes('/pages/index/index'));
  }
});

test('retrying a transient profile failure does not consume the verified OTP twice', async () => {
  const d = device(); await enter(d);
  d.fixture.profileFailure = true; d.mail.data.code = d.fixture.code; await d.mail.finish();
  assert.equal(d.saved.length, 0); assert.equal(d.storage.get('userSessionDisabled'), true);
  d.fixture.profileFailure = false; await d.mail.finish();
  assert.equal(d.saved.length, 1); assert.equal(d.seen.filter(a => a === 'emailLoginFinish').length, 1);
});

test('the native route guard allows only the login variant while signed out', () => {
  const calls = [], storage = new Map([['userSessionDisabled', true]]);
  const page = { route: 'pages/mine/email-link/index', options: { mode: 'login' } };
  const app = loadEntry('app.js', { getCurrentPages: () => [page], require: () => ({}),
    wx: { getStorageSync: k => storage.get(k), setStorageSync: (k,v) => storage.set(k,v), reLaunch: t => calls.push(t.url) } });
  app.enforceIdentityGate();
  assert.equal(calls.length, 0); assert.ok(!storage.has('postLoginRouteV1'));
  page.options = {};
  app.enforceIdentityGate();
  assert.deepEqual(calls, ['/pages/auth/index']);
  assert.equal(storage.get('postLoginRouteV1'), '/pages/mine/email-link/index');
});

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function nativeSession() {
  const original = { nickName: 'Original', avatarUrl: 'cloud://old', identityConfirmed: true };
  const storage = new Map([['userInfo', original]]), timers = [], calls = [];
  const wx = { getStorageSync: key => storage.get(key), setStorageSync: (key, value) => storage.set(key, value),
    removeStorageSync: key => storage.delete(key), showToast() {}, reLaunch() {},
    showModal: ({ success }) => success({ confirm: true }),
    cloud: { callFunction({ data }) {
      const reply = deferred(); calls.push({ action: data.action, reply }); return reply.promise;
    }, uploadFile() { assert.fail('Unexpected upload'); } }
  };
  const ctx = { wx, setTimeout: work => timers.push(work), getApp: () => app,
    require: name => name.includes('market-cloud') ? market : name.includes('user-cloud') ? users : {} };
  function loadUtility(relative) {
    const mod = { exports: {} };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', relative), 'utf8'),
      { ...ctx, module: mod, require: name => require(path.join(__dirname, '../utils', name)) });
    return mod.exports;
  }
  const users = loadUtility('utils/user-cloud.js'), market = loadUtility('utils/market-cloud.js');
  const app = loadEntry('app.js', ctx), settings = loadEntry('pages/mine/settings/index.js', ctx);
  const mine = loadEntry('pages/mine/index/index.js', ctx);
  return { app, wx, storage, calls, timers, users, market, mine, original,
    logout: () => settings.onLogout(),
    signin: profile => { storage.delete('userSessionDisabled'); storage.set('userInfo', profile); }
  };
}

test('logout discards in-flight profile reads even after sign-in and keeps the new refresh in flight', async () => {
  const s = nativeSession(), next = { ...s.original, nickName: 'Next' };
  const old = s.app.syncUserProfile();
  s.logout();
  assert.equal(await s.app.syncUserProfile(), null);
  s.signin(next);
  const fresh = s.app.syncUserProfile();
  s.calls[0].reply.resolve({ result: { ok: true, profile: { ...s.original, avatarUrl: 'wxfile://stale' } } });
  assert.equal(await old, null);
  assert.equal(s.storage.get('userInfo'), next);
  const duplicate = s.app.syncUserProfile();
  assert.deepEqual(s.calls.map(call => call.action), ['get', 'get']);
  s.calls[1].reply.resolve({ result: { ok: true, profile: next } });
  assert.equal(await fresh, next); assert.equal(await duplicate, next);
  assert.equal(s.storage.get('userInfo').nickName, 'Next');
});

test('dashboard results arriving after logout do not restore a profile, counters or admin state', async () => {
  const s = nativeSession();
  Object.assign(s.original, { cloudSynced: true, phoneBound: true });
  const old = s.mine.refreshStats(true);
  s.logout(); s.signin({ ...s.original, nickName: 'Current' });
  const fresh = s.mine.refreshStats(true);
  s.calls[0].reply.resolve({ result: { ok: true, profile: s.original, stats: { mineCount: 999 }, permissions: { isAdmin: true } } });
  await old;
  assert.equal(s.storage.get('userInfo').nickName, 'Current');
  assert.equal(s.storage.has('mineStatsCacheV1'), false);
  assert.equal(s.mine.data.isAdmin, false);
  s.calls[1].reply.resolve({ result: { ok: true, profile: s.storage.get('userInfo'), stats: { mineCount: 2 } } });
  await fresh;
  assert.equal(s.mine.data.myServicesCount, 2);
});

test('a maintenance timer queued before logout cannot run for a newly signed-in user', async () => {
  const s = nativeSession();
  s.app.scheduleMaintenance();
  s.logout(); s.signin(s.original); s.app.scheduleMaintenance();
  await s.timers.shift()();
  assert.equal(s.calls.length, 0);
  s.app.scheduleMaintenance();
  assert.equal(s.timers.length, 1, 'the earlier callback must preserve the current scheduled repair');
  const current = s.timers.shift()();
  assert.equal(s.calls[0].action, 'mineMedia');
  s.calls[0].reply.resolve({ result: { ok: true, items: [] } });
  await current;
  assert.equal(s.storage.get('temporaryCloudMediaMigrationV1'), true);
});

test('in-flight media lookup and image upload cannot start repair writes after a session change', async () => {
  const s = nativeSession();
  s.app.scheduleMaintenance();
  const repairing = s.timers.shift()();
  s.logout(); s.signin(s.original);
  s.calls[0].reply.resolve({ result: { ok: true, items: [{ _id: 'old', images: ['wxfile://old'] }] } });
  await repairing;
  assert.deepEqual(s.calls.map(call => call.action), ['mineMedia']);
  assert.equal(s.storage.has('temporaryCloudMediaMigrationV1'), false);
  const started = deferred(), uploaded = deferred();
  s.wx.cloud.uploadFile = () => { started.resolve(); return uploaded.promise; };
  const saving = s.market.saveItem({ id: 'old', images: ['wxfile://photo'] }, 'old');
  await started.promise;
  s.logout(); s.signin(s.original);
  uploaded.resolve({ fileID: 'cloud://old-file' });
  await assert.rejects(saving, /账号已变更/);
  assert.deepEqual(s.calls.map(call => call.action), ['mineMedia']);
});

test('a profile avatar upload that completes after logout cannot start a profile save', async () => {
  const s = nativeSession(), started = deferred(), uploaded = deferred();
  s.wx.cloud.uploadFile = () => { started.resolve(); return uploaded.promise; };
  const save = s.users.saveProfile({ nickName: 'Old', avatarUrl: 'wxfile://old' }, s.app.sessionVersion);
  await started.promise;
  s.logout(); s.signin(s.original);
  uploaded.resolve({ fileID: 'cloud://old-avatar' });
  await assert.rejects(save, /账号已变更/);
  assert.equal(s.calls.length, 0);
});
