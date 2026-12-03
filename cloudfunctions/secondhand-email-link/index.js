'use strict';

const https = require('node:https');
const cloud = require('wx-server-sdk');
const { createLink, fail, digest } = require('./link');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const attempts = 'secondhand_email_challenges';
const agent = new https.Agent({ keepAlive: true });
const missing = error => /document.*(?:does not exist|not exist|not found)|DOCUMENT_NOT_FOUND|文档不存在/i
  .test(error.errMsg || error.message || '');

async function readRow(ref) {
  try {
    const { data } = await ref.get();
    const row = Array.isArray(data) ? data[0] : data;
    if (!row) return null;
    const { _id, ...fields } = row;
    return fields;
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

function authClient(env, key) {
  if (!/^[a-z0-9-]+$/.test(env || '') || !key) fail('AUTH_UNAVAILABLE', '账号服务尚未配置');
  function request(path, method, token, body, device, captcha) {
    const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
    if (device) headers['x-device-id'] = digest(device).slice(0, 32);
    if (captcha) headers['x-captcha-token'] = captcha;
    return new Promise((resolve, reject) => {
      const req = https.request({ hostname: env + '.api.tcloudbasegateway.com', path: '/auth/v1/' + path,
        method, headers, agent, timeout: 4500 }, res => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', part => { raw += part; });
        res.on('error', reject);
        res.on('end', () => {
          let data;
          try { data = raw ? JSON.parse(raw) : {}; } catch { return reject(new Error('auth_response')); }
          if (res.statusCode >= 200 && res.statusCode < 300 && !data.error && !data.error_code) return resolve(data);
          const reason = String(data.error?.code || data.error || data.code || '').toLowerCase();
          let code = 'AUTH_UNAVAILABLE', message = '账号服务未完成请求，请稍后重试';
          if (reason.startsWith('captcha_')) { code = reason; message = '请先完成图形验证'; }
          else if (res.statusCode === 409 || /already_exists|already_bound|already_used/.test(reason)) { code = 'ACCOUNT_CONFLICT'; message = '这个邮箱已关联其他账号'; }
          else if (res.statusCode === 429) { code = 'RATE_LIMITED'; message = '请求过于频繁，请稍后重试'; }
          else if (res.statusCode === 401) { code = 'AUTH_REQUIRED'; message = '登录已过期，请重新进入'; }
          else if (path === 'verification/verify' && res.statusCode < 500) { code = 'INVALID_CODE'; message = '验证码错误或已失效'; }
          reject(Object.assign(new Error(message), { code }));
        });
      });
      req.on('timeout', () => req.destroy(new Error('auth_timeout')));
      req.on('error', reject);
      req.end(body ? JSON.stringify(body) : undefined);
    });
  }
  return {
    me: (token, device) => request('user/me', 'GET', token, null, device),
    // CloudBase Auth v3 updateUser({email}) sends and verifies a reauthentication
    // challenge before editing the signed-in user's basic info. The service owns
    // the challenge/address/subject association across these HTTP operations.
    send: (token, uid, email, captcha) => request('verification', 'POST', token, { email, usage: 'reauthentication' }, uid, captcha),
    sendLogin: (uid, email, captcha) => request('verification', 'POST', key, { target: 'ANY', email }, uid, captcha),
    signIn: (uid, verification_token) => request('signin', 'POST', key, { verification_token }, uid),
    verify: (uid, verification_id, verification_code) => request('verification/verify', 'POST', key, { verification_id, verification_code }, uid),
    setVerifiedContact: (token, uid, email) => request('user/basic/edit', 'POST', token, { email }, uid),
    captcha: uid => request('captcha/data', 'POST', key, {}, uid),
    verifyCaptcha: (uid, token, answer) => request('captcha/data/verify', 'POST', key, { token, key: answer }, uid)
  };
}

const store = {
  read: id => readRow(db.collection(attempts).doc(id)),
  async hasOriginal(openId) {
    const result = await db.collection('user_profiles').where({ _id: openId }).limit(1).field({ _id: true, status: true }).get();
    if (result.data[0]?.status === 'banned') fail('ACCOUNT_RESTRICTED', '账号已被限制使用');
    return result.data.length === 1;
  },
  async change(keys, update) {
    const tx = await db.runTransaction(async transaction => {
      const refs = keys.map(id => transaction.collection(attempts).doc(id));
      const rows = [];
      for (const ref of refs) rows.push(await readRow(ref));
      const writes = new Map();
      const result = update(rows, (key, row) => writes.set(key, row));
      for (const [key, row] of writes) {
        const ref = refs[keys.indexOf(key)];
        if (!row) await ref.remove();
        else if (row.kind === 'email-login-receipt') await ref.set({ data: row });
        else await ref.set({ data: { ...row, purgeAt: new Date(Math.max(row.expires || 0, row.leaseUntil || 0)) } });
      }
      return { value: result ?? null };
    });
    return (tx?.result ?? tx)?.value;
  }
};

function clientKeyForEnvironment(env, key) {
  // Only the environment's public client key can ever leave the function.
  try {
    const [head, body, signature, extra] = key.split('.');
    if (!head || !body || !signature || extra !== undefined) return '';
    const header = JSON.parse(Buffer.from(head, 'base64url').toString('utf8'));
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (header.alg === 'RS256' && claims.project_id === env && claims.meta?.platform === 'PublishableKey' &&
        (claims.is_system_admin == null || claims.is_system_admin === false) && (!claims.role || claims.role === 'anon')) return key;
  } catch { /* Bad configuration fails closed. */ }
  return '';
}

exports.main = async event => {
  try {
    const context = cloud.getWXContext();
    const environmentId = process.env.TCB_ENV || process.env.SCF_NAMESPACE || context.ENV;
    const publishableKey = clientKeyForEnvironment(environmentId, process.env.CLOUDBASE_PUBLISHABLE_KEY);
    const auth = authClient(environmentId, publishableKey);
    // API-gateway callers carry the original authenticated token. The native
    // mini-program always uses OPENID/APPID from the trusted WeChat runtime.
    const accessToken = context.OPENID || context.APPID ? '' : event.tcbContext?.accessToken;
    const emailDeliveryEnabled = process.env.EMAIL_DELIVERY_ENABLED === 'true';
    const data = await createLink({ auth, store, emailDeliveryEnabled, environmentId, publishableKey })(event,
      { accessToken, openId: context.OPENID, appId: context.APPID });
    return { ok: true, data };
  } catch (error) {
    const known = ['AUTH_REQUIRED','ACCOUNT_RESTRICTED','AUTH_UNAVAILABLE','EMAIL_DELIVERY_DISABLED','ORIGINAL_ACCOUNT_REQUIRED','ACCOUNT_CONFLICT','IDENTITY_MISMATCH','INVALID_ACTION','INVALID_EMAIL','INVALID_CODE','CHALLENGE_EXPIRED','BINDING_BUSY','BINDING_UNCONFIRMED','RATE_LIMITED','captcha_required','captcha_invalid'];
    const safe = known.includes(error.code);
    return { ok: false, error: { code: safe ? error.code : 'LINK_UNAVAILABLE', message: safe ? error.message : '暂时无法连接账号服务，请稍后重试' } };
  }
};
