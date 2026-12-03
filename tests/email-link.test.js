'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createLink } = require('../cloudfunctions/secondhand-email-link/link');

function fixture() {
  const external = { sub: 'other', email: 'taken@example.invalid', email_verified: true, providers: [] };
  const owner = { sub: 'original', providers: [{ id: 'wx-mini', provider_user_id: 'old-openid' }] };
  const profiles = { first: owner, second: external, third: { sub: 'second-wechat', providers: [] } };
  const db = new Map(), issued = new Map(), edits = [];
  let ticks = 100, counter = 0, confirmed = true, issueFlag = true;
  const historical = Object.freeze({ item: 'old-openid', chat: 'old-openid' });
  const auth = {
    me: async token => { if (!profiles[token]) throw Error('invalid token'); return { ...profiles[token] }; },
    send: async (token, uid, email) => {
      assert.equal(profiles[token].sub, uid);
      const id = 'message-' + ++counter;
      issued.set(id, { uid, email });
      return { verification_id: id, is_user: issueFlag && Object.values(profiles).some(p => p.email === email) };
    },
    verify: async (uid, id, code) => {
      assert.equal(issued.get(id)?.uid, uid);
      if (code !== '123456') throw Object.assign(new Error('bad verification'), { code: 'INVALID_CODE' });
      issued.delete(id);
      return { verification_token: 'opaque-proof' };
    },
    setVerifiedContact: async (token, uid, email) => {
      assert.equal(profiles[token].sub, uid);
      assert.ok(!Object.values(profiles).some(p => p.sub !== uid && p.email === email), 'an occupied contact must not reach a write');
      Object.assign(profiles[token], { email, email_verified: confirmed });
      edits.push(uid);
    }
  };
  const store = { read: async key => db.get(key), hasOriginal: async id => id === 'old-openid', async change(keys, fn) {
    const pending = new Map(), result = fn(keys.map(k => db.get(k)), (k, value) => pending.set(k, value));
    for (const [k, value] of pending) value ? db.set(k, value) : db.delete(k);
    return result;
  } };
  const handle = createLink({ auth, store, emailDeliveryEnabled: true, originalAppId: 'wx-mini', clock: () => ticks,
    environmentId: 'fixture', publishableKey: 'public-key-fixture' });
  const invoke = (action, token, value = {}) => handle({ ...value, action }, { accessToken: token });
  const begin = (token, email) => invoke('begin', token, { email });
  const finish = (token, email, attempt, code = '123456') => invoke('finish', token, { email, attempt, code });
  return { handle, invoke, begin, finish, auth, store, profiles, edits, db, historical, advance: value => { ticks += value; },
    verifyEmail: flag => { confirmed = flag; }, issueFlag: flag => { issueFlag = flag; } };
}
const rejects = (promise, code) => assert.rejects(promise, e => e.code === code);
const native = { openId: 'old-openid', appId: 'wx-mini' };
const nativeProof = { action: 'verifyWechat', nativeAccessToken: 'first' };
test('default configuration pauses both send paths without reserving a challenge or hiding existing links', async () => {
  const f = fixture(), email = 'owner@example.invalid';
  Object.assign(f.profiles.first, { email, email_verified: true });
  f.store.change = () => assert.fail('a paused send must not open a transaction');
  f.auth.send = f.auth.sendLogin = () => assert.fail('a paused send must not request a message');
  const handle = createLink({ auth: f.auth, store: f.store, originalAppId: 'wx-mini' });
  const caller = { accessToken: 'first' };
  for (const action of ['begin', 'emailLoginBegin']) {
    await rejects(handle({ action, email, emailDeliveryEnabled: true }, caller), 'EMAIL_DELIVERY_DISABLED');
  }
  const status = await handle({ action: 'status' }, caller);
  assert.deepEqual(status, { userId: 'original', emailAvailable: true, emailDeliveryEnabled: false,
    emailLinked: true, maskedEmail: 'o***@example.invalid' });
  const boot = await handle(nativeProof, native);
  assert.ok(!('accessToken' in boot) && !('session' in boot));
  assert.equal(boot.emailDeliveryEnabled, false);
  assert.equal(boot.emailLinked, true);
});

test('pausing new sends still allows both previously issued challenges to finish', async () => {
  const f = fixture(), email = 'owner@example.invalid', caller = { accessToken: 'first' };
  const paused = createLink({ auth: f.auth, store: f.store, originalAppId: 'wx-mini', clock: () => 100 });
  const binding = await f.begin('first', email);
  const result = await paused({ action: 'finish', attempt: binding.attempt, email, code: '123456' }, caller);
  assert.equal(result.emailLinked, true);
  assert.equal(result.emailDeliveryEnabled, false);
  f.auth.sendLogin = (uid, target) => f.auth.send('first', uid, target);
  f.auth.signIn = () => ({ sub: 'original', access_token: 'first' });
  const login = await f.invoke('emailLoginBegin', 'first', { email });
  const verified = await paused({ action: 'emailLoginFinish', attempt: login.attempt, email, code: '123456' }, caller);
  assert.deepEqual(verified, { userId: 'original', emailLoginVerified: true });
});

test('the original native account, mailbox and all new sessions keep one subject and old ownership', async () => {
  const f = fixture(), email = 'owner@example.invalid';
  const boot = await f.handle(nativeProof, native);
  assert.equal(boot.userId, 'original');
  const { attempt } = await f.handle({ action: 'begin', nativeAccessToken: 'first', email: ' OWNER@example.invalid ' }, native);
  const bound = await f.handle({ action: 'finish', nativeAccessToken: 'first', email, attempt, code: '123456' }, native);
  assert.deepEqual(bound, { userId: boot.userId, emailAvailable: true, emailDeliveryEnabled: true, emailLinked: true, maskedEmail: 'o***@example.invalid' });
  assert.deepEqual(await f.finish('first', email, attempt), bound);
  assert.deepEqual(f.edits, ['original']);
  assert.deepEqual(f.historical, { item: 'old-openid', chat: 'old-openid' });
  assert.ok(!JSON.stringify([...f.db.values()]).includes(email));
});
test('a verified address owned by a different user is refused; native context must match the provider', async () => {
  const f = fixture();
  for (const caller of [{}, { openId: 'not-owner', appId: 'wx-mini' }, { openId: 'old-openid', appId: 'other-app' }]) {
    await assert.rejects(f.handle({ ...nativeProof, openId: 'old-openid', appId: 'wx-mini' }, caller));
  }
  const target = 'taken@example.invalid', { attempt } = await f.begin('first', target);
  await rejects(f.finish('first', target, attempt, '000000'), 'INVALID_CODE');
  await rejects(f.finish('first', target, attempt), 'ACCOUNT_CONFLICT');
  await rejects(f.begin('second', 'another@example.invalid'), 'ACCOUNT_CONFLICT');
  assert.equal(f.edits.length, 0);
});
test('challenge is scoped to the original user, address and deadline; a replacement invalidates the old attempt', async () => {
  const f = fixture(), email = 'mine@example.invalid';
  const original = await f.begin('first', email);
  await rejects(f.finish('third', email, original.attempt), 'CHALLENGE_EXPIRED');
  await rejects(f.finish('first', 'other@example.invalid', original.attempt), 'CHALLENGE_EXPIRED');
  const next = await f.begin('first', email);
  await rejects(f.finish('first', email, original.attempt), 'CHALLENGE_EXPIRED');
  f.advance(5 * 60 * 1000);
  await rejects(f.finish('first', email, next.attempt), 'CHALLENGE_EXPIRED');
  assert.equal(f.edits.length, 0);
});
test('two accounts that started before either email was registered cannot both claim it', async () => {
  const f = fixture(), email = 'same@example.invalid';
  const a = await f.begin('first', email), b = await f.begin('third', email);
  const results = await Promise.allSettled([f.finish('first', email, a.attempt), f.finish('third', email, b.attempt)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'ACCOUNT_CONFLICT');
  assert.equal(f.edits.length, 1);
});
test('unconfirmed email, exhaustion and lost replies never report false success', async () => {
  const f = fixture(), email = 'target@example.invalid';
  let { attempt } = await f.begin('first', email);
  for (let i = 0; i < 5; i++) await rejects(f.finish('first', email, attempt, '000000'), 'INVALID_CODE');
  await rejects(f.finish('first', email, attempt), 'CHALLENGE_EXPIRED');
  attempt = (await f.begin('first', email)).attempt;
  f.verifyEmail(false);
  await rejects(f.finish('first', email, attempt), 'BINDING_UNCONFIRMED');
  assert.equal((await f.invoke('status', 'first')).emailLinked, false);
});

test('the native screen sends the bearer only to this environment and drops it when hidden', async () => {
  const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
  let page, release;
  const requests = [];
  const wx = {
    getStorageSync: k => k === 'userInfo' ? { signed: true } : false,
    request() { assert.fail('Must not call ordinary HTTP'); }
  };
  let signedUser = 'owner';
  const transport = {
    authorize: async () => ({ account: { userId: signedUser, emailLinked: false }, session: { access_token: 'private-token' } }),
    callAccount(env, action, data, token) {
      requests.push({ env, action });
      assert.equal(env, 'cloud1-d9glh048lb56b8a00');
      assert.equal(token, 'private-token');
      return new Promise(resolve => { release = () => resolve({ userId: 'owner', attempt: 'new-code' }); });
    }
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../pages/mine/email-link/index.js'), 'utf8'), {
    require: name => name.endsWith('native-wechat-account') ? transport : { isSignedIn: user => !!user?.signed }, wx, Page(obj) { page = obj; }
  });
  page.setData = value => Object.assign(page.data, value);
  page.onShow();
  await page.open();
  assert.equal(page.data.userId, 'owner');
  assert.ok(!JSON.stringify(page.data).includes('private-token'));
  page.data.email = 'owner@example.invalid';
  const flight = page.send();
  assert.deepEqual(requests, [{ env: 'cloud1-d9glh048lb56b8a00', action: 'begin' }]);
  page.onHide();
  release();
  await flight;
  assert.equal(page._access, '');
  assert.equal(page.data.attempt, '');
  assert.equal(page.data.userId, '');
  await page.onShow();
  assert.equal(page.data.email, 'owner@example.invalid');
  page.data.attempt = 'mail-in-progress';
  page.onHide();
  await page.onShow();
  assert.equal(page.data.attempt, 'mail-in-progress');
  page.onHide();
  signedUser = 'different-user';
  await page.onShow();
  assert.equal(page.data.email, '');
  assert.equal(page.data.attempt, '');
});

test('an unrelated account and an email-only newcomer cannot bootstrap another WeChat user', async () => {
  const f = fixture();
  let calls = 0;
  const me = f.auth.me;
  f.auth.me = async token => { calls++; return me(token); };
  const input = { action: 'prepareWechat' };
  await rejects(f.handle(input, { openId: 'new-wechat', appId: 'wx-mini' }), 'ORIGINAL_ACCOUNT_REQUIRED');
  assert.deepEqual(await f.handle(input, native), { environmentId: 'fixture', publishableKey: 'public-key-fixture' });
  assert.equal(calls, 0);
  await rejects(f.handle({ ...nativeProof, nativeAccessToken: 'second' }, native), 'IDENTITY_MISMATCH');
  assert.equal(calls, 1);
});

test('native challenge endpoints cannot use a body-supplied account or fall back to a gateway credential', async () => {
  const f = fixture();
  for (const action of ['status', 'begin', 'finish', 'captcha', 'verifyCaptcha', 'emailLoginBegin', 'emailLoginFinish']) {
    const request = { action, uid: 'original', email: 'owner@example.invalid' };
    await rejects(f.handle({ ...request, nativeAccessToken: 'first' }, { accessToken: 'first' }), 'AUTH_REQUIRED');
    await rejects(f.handle(request, { ...native, accessToken: 'first' }), 'AUTH_REQUIRED');
    await rejects(f.handle({ ...request, nativeAccessToken: 'second' }, { ...native, accessToken: 'first' }), 'IDENTITY_MISMATCH');
  }
  assert.equal(f.db.size, 0);
  assert.equal(f.edits.length, 0);
  assert.equal((await f.invoke('status', 'first')).userId, 'original');
});

test('original native email sign-in rechecks a distinct OTP login grant and never edits the contact', async () => {
  const f = fixture(), email = 'owner@example.invalid';
  Object.assign(f.profiles.first, { email, email_verified: true });
  f.auth.sendLogin = (subject, target) => f.auth.send('first', subject, target);
  let wrong = true;
  f.auth.signIn = async () => wrong ? { sub: 'other', access_token: 'second' } : { sub: 'original', access_token: 'first' };
  const begin = () => f.invoke('emailLoginBegin', 'first', { email });
  const finish = (attempt, code = '123456') => f.invoke('emailLoginFinish', 'first', { attempt, email, code });
  await rejects(f.invoke('emailLoginBegin', 'first', { email: 'taken@example.invalid' }), 'IDENTITY_MISMATCH');
  const a = await begin();
  await rejects(finish(a.attempt, '000000'), 'INVALID_CODE');
  await rejects(finish(a.attempt), 'IDENTITY_MISMATCH');
  wrong = false;
  const b = await begin();
  assert.deepEqual(await finish(b.attempt), { userId: 'original', emailLoginVerified: true });
  await rejects(finish(b.attempt), 'CHALLENGE_EXPIRED');
  assert.deepEqual(f.edits, []);
});
test('authoritative matching email provider can confirm a missing verification flag but cannot override false', async () => {
  const f = fixture(), p = f.profiles.first;
  p.email = 'owner@example.invalid';
  const pending = await f.invoke('status', 'first');
  assert.equal(pending.emailLinked, false);
  assert.equal(pending.emailPending, true);
  p.providers.push({ id: 'email', provider_user_id: 'OWNER@example.invalid' });
  assert.equal((await f.invoke('status', 'first')).emailLinked, true);
  p.email_verified = false;
  assert.equal((await f.invoke('status', 'first')).emailLinked, false);
});

test('a saved email without a verification flag is confirmed only by a real login to the same legacy subject', async () => {
  const f = fixture(), email = 'owner@example.invalid';
  f.auth.setVerifiedContact = async (token, uid, address) => {
    assert.deepEqual([token, uid, address], ['first', 'original', email]);
    f.profiles.first.email = address; // Mirrors the live Auth response with no verification flag.
  };
  const invokeNative = (action, extras = {}) => f.handle({ action, nativeAccessToken: 'first', email, ...extras }, native);
  const first = await invokeNative('begin');
  const saved = await invokeNative('finish', { attempt: first.attempt, code: '123456' });
  assert.equal(saved.emailLinked, false);
  assert.equal(saved.emailPending, true);
  assert.equal(f.db.size, 1, 'only the binding reservation exists before any successful login');
  f.auth.sendLogin = async (uid, address) => f.auth.send('first', uid, address);
  f.auth.signIn = async () => ({ sub: 'other', access_token: 'second' });
  const wrong = await invokeNative('begin');
  await rejects(invokeNative('finish', { attempt: wrong.attempt, code: '123456' }), 'IDENTITY_MISMATCH');
  assert.equal((await invokeNative('status')).emailLinked, false);
  f.auth.signIn = async () => ({ sub: 'original', access_token: 'first' });
  const right = await invokeNative('begin');
  const proved = await invokeNative('finish', { attempt: right.attempt, code: '123456' });
  assert.equal(proved.emailLinked, true);
  assert.equal((await invokeNative('status')).emailLinked, true);
  assert.equal((await f.invoke('status', 'first')).emailLinked, true);
  const receipt = [...f.db.values()].find(row => row.kind === 'email-login-receipt');
  assert.ok(receipt && !JSON.stringify(receipt).includes(email));
  f.profiles.first.email = 'changed@example.invalid';
  assert.equal((await invokeNative('status')).emailLinked, false);
  f.profiles.first.email = email;
  f.profiles.first.email_verified = false;
  assert.equal((await invokeNative('status')).emailLinked, false);
});

test('the saved contact cannot be called bound if the Auth sign-in route does not recognize it', async () => {
  const f = fixture(), email = 'owner@example.invalid';
  f.profiles.first.email = email;
  f.auth.sendLogin = async () => ({ verification_id: 'unused', is_user: false });
  await rejects(f.handle({ action: 'begin', nativeAccessToken: 'first', email }, native), 'BINDING_UNCONFIRMED');
  assert.equal((await f.invoke('status', 'first')).emailLinked, false);
  assert.equal(f.db.size, 0);
});
test('the original account restriction blocks bootstrap and further account operations', async () => {
  const f = fixture();
  f.store.hasOriginal = async () => { throw Object.assign(new Error('restricted'), { code: 'ACCOUNT_RESTRICTED' }); };
  await rejects(f.handle({ action: 'prepareWechat' }, native), 'ACCOUNT_RESTRICTED');
  await rejects(f.handle(nativeProof, native), 'ACCOUNT_RESTRICTED');
  for (const action of ['begin','finish','emailLoginBegin','status']) await rejects(f.invoke(action, 'first', { email: 'new@example.invalid' }), 'ACCOUNT_RESTRICTED');
  assert.deepEqual(f.edits, []);
});
