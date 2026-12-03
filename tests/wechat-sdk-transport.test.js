'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const bundled = readFileSync(path.join(root, 'utils/cloudbase-v3/index.js'));
const wrapper = readFileSync(path.join(root, 'utils/native-wechat-account.js'), 'utf8');
const env = 'wechat-fixture-environment';
const appId = 'wx0000000000000001';
const key = 'fixture-publishable-key';
const subject = 'existing-account';
const privateAccess = 'fixture-user-bearer';

function setup() {
  const pendingCalls = [], localWrites = [];
  let loginAttempt = 0;
  const mode = { wrongSubject: false, permit: true };
  const { wx } = { wx: {
    getDeviceInfo: () => ({ platform: 'ios' }), getSystemInfoSync: () => ({ platform: 'ios' }),
    getAccountInfoSync: () => ({ miniProgram: { appId } }), connectSocket() {},
    getStorageSync() {}, setStorageSync: (k, v) => localWrites.push([k, v]), removeStorageSync() {},
    request() { assert.fail('Identity must use the native cloud channel'); },
    login({ success }) { success({ code: 'one-time-' + ++loginAttempt }); },
    getRendererUserAgent: async () => 'test',
    cloud: {
      async callFunction({ name, data, config }) {
        if (name === 'secondhand-email-link') {
          assert.equal(config.env, env);
          pendingCalls.push(data.action);
          if (data.action === 'prepareWechat') {
            assert.deepEqual(Object.keys(data), ['action']);
            return { result: mode.permit ? { ok: true, data: { environmentId: env, publishableKey: key } }
              : { ok: false, error: { code: 'ORIGINAL_ACCOUNT_REQUIRED', message: 'No legacy account' } } };
          }
          assert.equal(data.action, 'verifyWechat');
          assert.equal(data.nativeAccessToken, privateAccess);
          assert.deepEqual(Object.keys(data), ['action', 'nativeAccessToken']);
          return { result: { ok: true, data: { userId: mode.wrongSubject ? 'different' : subject } } };
        }
        assert.equal(name, 'httpOverCallFunction');
        const url = new URL(data.url);
        assert.equal(url.hostname, env + '.api.tcloudbasegateway.com');
        const hdr = Object.fromEntries(Object.entries(data.headers).map(([k, v]) => [k.toLowerCase(), v]));
        const params = typeof data.body === 'string' ? JSON.parse(data.body) : data.body;
        pendingCalls.push(url.pathname);
        let body;
        if (url.pathname === '/auth/v1/provider/token') {
          assert.equal(params.provider_id, appId);
          assert.equal(params.provider_code, 'one-time-' + loginAttempt);
          assert.equal(params.provider_params.provider_code_type, 'open_id');
          body = { provider_token: 'provider-grant' };
        } else if (url.pathname === '/auth/v1/signin/with/provider') {
          assert.equal(params.provider_token, 'provider-grant');
          body = { sub: subject, access_token: privateAccess, refresh_token: 'fixture-private-refresh',
            expires_in: 7200, token_type: 'Bearer' };
        } else {
          assert.equal(url.pathname, '/auth/v1/user/me');
          assert.equal(hdr.authorization, 'Bearer ' + privateAccess);
          body = { sub: subject, providers: [{ id: appId, provider_user_id: 'existing-openid' }] };
        }
        return { result: { statusCode: 200, body } };
      }
    }
  } };
  const sdk = { exports: {} };
  const context = vm.createContext({
    wx, Page() {}, App() {}, console, URL, URLSearchParams, Headers, TextEncoder, TextDecoder,
    setTimeout: (...args) => setTimeout(...args).unref(), clearTimeout,
    setInterval: (...args) => setInterval(...args).unref(), clearInterval,
    module: sdk, exports: sdk.exports, require: () => sdk.exports
  });
  vm.runInContext(bundled.toString(), context, { filename: 'pinned-cloudbase-sdk.js' });
  const loaded = { exports: {} };
  context.module = loaded;
  vm.runInContext(wrapper, context);
  return { ...loaded.exports, pendingCalls, mode, localWrites };
}

test('pinned official mini-program bundle is byte-for-byte from @cloudbase/js-sdk 3.9.3', () => {
  assert.equal(createHash('sha256').update(bundled).digest('hex'),
    '390fa9765a10b7e4b16f313ba0116f07ea88ed46b2f400d2d0e3c07ad9fba6ce');
});

test('official SDK makes provider grant, sign-in and user read on native cloud, with no device token storage', async () => {
  const { authorize, pendingCalls, localWrites } = setup();
  const result = await authorize(env);
  assert.equal(result.account.userId, subject);
  assert.equal(result.session.access_token, privateAccess);
  assert.equal(pendingCalls[0], 'prepareWechat');
  assert.equal(pendingCalls.at(-1), 'verifyWechat');
  assert.deepEqual([...new Set(pendingCalls.slice(1, -1))],
    ['/auth/v1/provider/token', '/auth/v1/signin/with/provider', '/auth/v1/user/me']);
  assert.ok(!JSON.stringify(localWrites).includes('fixture-private'));
  assert.ok(!JSON.stringify(localWrites).includes(privateAccess));
  assert.ok(!localWrites.some(([name]) => /credentials|user_info/.test(name)));
});

test('legacy guard precedes SDK and a verified subject must match the SDK session', async () => {
  const { authorize, pendingCalls, mode } = setup();
  mode.permit = false;
  await assert.rejects(authorize(env), { code: 'ORIGINAL_ACCOUNT_REQUIRED' });
  assert.deepEqual(pendingCalls, ['prepareWechat']);
  mode.permit = true;
  mode.wrongSubject = true;
  await assert.rejects(authorize(env), /账号编号不一致/);
  mode.wrongSubject = false;
  assert.equal((await authorize(env)).account.userId, subject);
  const before = pendingCalls.length;
  assert.equal(await authorize(env, () => false), null);
  assert.equal(pendingCalls.length, before);
});
