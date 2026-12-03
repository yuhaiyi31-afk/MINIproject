// The official CloudBase SDK handles both exchanges through WeChat Cloud.
// Keep its credential store and its user cache private to this module in memory.
const functionName = 'secondhand-email-link';
let sdk;
let configuration;
let pending = Promise.resolve();

async function callAccount(environmentId, action, data = {}, token) {
  let reply;
  try {
    reply = await wx.cloud.callFunction({
      name: functionName, config: { env: environmentId },
      data: { ...data, action, ...(token ? { nativeAccessToken: token } : {}) }
    });
  } catch {
    throw new Error('无法连接账号服务，请检查网络后重试');
  }
  const result = reply?.result;
  if (result?.ok !== true) throw Object.assign(new Error(result?.error?.message || '邮箱绑定服务暂不可用'), { code: result?.error?.code });
  return result.data;
}

function authority(environmentId, accessKey) {
  if (configuration?.environmentId === environmentId && configuration.accessKey === accessKey) return configuration;
  if (!sdk) {
    sdk = require('./cloudbase-v3/index.js');
    // Use the SDK's official WeChat adapter with memory-only caching. SDK 3.9.3
    // otherwise prefers the adapter's persistent store even with persistence=none.
    const { runtime, adapter } = sdk.platform;
    if (runtime !== 'wx_mp') throw new Error('请在原微信小程序中核验身份');
    sdk.useAdapters({
      isMatch: () => true, runtime,
      genAdapter: () => ({ ...adapter, primaryStorage: 'none', localStorage: undefined, root: { globalThis: {} } })
    });
  }
  const entries = new Map();
  const storage = {
    getItem: key => entries.get(key) ?? null,
    setItem: (key, value) => entries.set(key, value),
    removeItem: key => entries.delete(key)
  };
  storage.getItemSync = storage.getItem;
  storage.setItemSync = storage.setItem;
  storage.removeItemSync = storage.removeItem;
  const app = sdk.init({
    env: environmentId, accessKey, persistence: 'none', storage, useWxCloud: true, wxCloud: wx.cloud,
    auth: { detectSessionInUrl: false }
  });
  const auth = app.auth({
    persistence: 'none', storage,
    baseRequest: () => { throw new Error('账号核验只允许使用微信云开发通道'); }
  });
  configuration = { environmentId, accessKey, auth, clear() { entries.clear(); app.cache.removeStore('user_info_' + environmentId); } };
  return configuration;
}

function authorize(environmentId, stillActive = () => true) {
  const operation = pending.then(async () => {
    if (!stillActive()) return null;
    const prepared = await callAccount(environmentId, 'prepareWechat');
    if (!stillActive()) return null;
    if (prepared?.environmentId !== environmentId || !prepared.publishableKey) throw new Error('微信核验环境与原账号环境不一致');
    const { auth, clear } = authority(environmentId, prepared.publishableKey);
    let session;
    try {
      // The SDK uses wx.login and native cloud relay for the provider grant
      // and sign-in. Never send the one-time WeChat code to our own HTTP API.
      const reply = await auth.signInWithOpenId({ useWxCloud: true });
      session = reply?.data?.session;
      if (reply?.error || !session?.access_token) throw new Error('missing SDK session');
    } catch {
      throw new Error('微信云开发未完成身份核验，请稍后重试');
    } finally {
      clear();
    }
    if (!stillActive()) return null;
    const account = await callAccount(environmentId, 'verifyWechat', {}, session.access_token);
    if (!stillActive()) return null;
    if (!account?.userId || (session.sub && session.sub !== account.userId)) throw new Error('微信账号编号不一致，请重新核验');
    return { account, session };
  });
  // Foreground transitions must not make two SDK exchanges share a cache.
  pending = operation.catch(() => {});
  return operation;
}

module.exports = { authorize, callAccount };
