'use strict';

const { createHash, randomBytes } = require('node:crypto');
const digest = value => createHash('sha256').update(value).digest('hex');
const ttl = 5 * 60 * 1000;
const lease = 90 * 1000;
function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function emailOf(value) {
  const email = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail('INVALID_EMAIL', '请输入有效的邮箱地址');
  return email;
}
function status(profile) {
  const email = profile.email || '';
  const at = email.indexOf('@');
  return { userId: profile.sub, emailAvailable: true, emailLinked: !!email && profile.email_verified === true,
    maskedEmail: at > 0 ? email.slice(0, 1) + '***' + email.slice(at) : '' };
}
function sameEmail(profile, email) {
  if (!profile.email) return false;
  if (String(profile.email).toLowerCase() !== email) fail('ACCOUNT_CONFLICT', '当前账号已登记其他邮箱，无法覆盖');
  return profile.email_verified === true;
}
const expired = () => fail('CHALLENGE_EXPIRED', '验证码已失效，请重新发送');
const occupied = () => fail('ACCOUNT_CONFLICT', '这个邮箱已关联其他账号，无法绑定');
const inFlight = () => fail('BINDING_BUSY', '上一条绑定请求正在处理，请稍后刷新');

function createLink({ auth, store, clock = Date.now, random = () => randomBytes(18).toString('hex') }) {
  return async function handle(input, caller) {
    if (input.action === 'openWechat') {
      // OPENID and APPID come exclusively from the native cloud invocation context.
      if (!caller.openId || !caller.appId || !input.code) fail('AUTH_REQUIRED', '请在原微信小程序中重新授权');
      if (!await store.hasOriginal(caller.openId)) fail('ORIGINAL_ACCOUNT_REQUIRED', '未找到原微信账号。请用已绑定邮箱或原用户名登录');
      const session = await auth.wechat(caller.appId, input.code, caller.openId);
      const profile = await auth.me(session.access_token, caller.openId);
      if (!session.sub || profile.sub !== session.sub || !Array.isArray(profile.providers) ||
          !profile.providers.some(p => p.id === caller.appId && p.provider_user_id === caller.openId)) {
        fail('IDENTITY_MISMATCH', '微信身份和原账号不一致，请重新进入');
      }
      if (input.fullSession === true) {
        if (!session.refresh_token) fail('AUTH_REQUIRED', '云端未返回完整会话');
        return { ...status(profile), session: { sub: profile.sub, access_token: session.access_token,
          refresh_token: session.refresh_token, expires_in: session.expires_in } };
      }
      return { ...status(profile), accessToken: session.access_token };
    }
    const bearer = caller.accessToken;
    if (!bearer) fail('AUTH_REQUIRED', '登录已过期，请重新登录');
    const profile = await auth.me(bearer);
    const uid = profile.sub;
    if (!uid || typeof uid !== 'string') fail('AUTH_REQUIRED', '无法核对账号编号');
    if (input.action === 'status') return status(profile);
    const userKey = 'u-' + digest(uid);
    if (input.action === 'captcha') return { ...await auth.captcha(uid), userId: uid };
    if (input.action === 'verifyCaptcha') return { ...await auth.verifyCaptcha(uid, input.token, input.answer), userId: uid };
    if (!['begin', 'finish'].includes(input.action)) fail('INVALID_ACTION', '不支持的账号操作');
    const email = emailOf(input.email);
    if (sameEmail(profile, email)) return status(profile);
    const emailKey = 'e-' + digest(email);
    if (input.action === 'begin') {
      const attempt = random();
      // Reserve before sending so a concurrent/stale response cannot replace a newer attempt.
      await store.change([userKey], ([last], put) => {
        if (last?.leaseUntil > clock()) inFlight();
        put(userKey, { attempt, emailKey, phase: 'sending', leaseUntil: clock() + lease, expires: clock() + ttl });
      });
      try {
        const sent = await auth.send(bearer, uid, email, input.captchaToken);
        if (!sent.verification_id) fail('AUTH_UNAVAILABLE', '邮箱服务未返回验证码请求编号');
        await store.change([userKey], ([row], put) => {
          if (row?.attempt !== attempt) expired();
          put(userKey, { attempt, emailKey, verificationId: sent.verification_id, occupied: sent.is_user === true && !profile.email, phase: 'ready', tries: 0, expires: clock() + ttl });
        });
        return { userId: uid, attempt };
      } catch (error) {
        await store.change([userKey], ([row], put) => { if (row?.attempt === attempt) put(userKey, null); });
        throw error;
      }
    }
    if (!/^[0-9]{6}$/.test(String(input.code || '')) || !input.attempt) fail('INVALID_CODE', '请输入邮件中的六位验证码');
    const requestId = random();
    const challenge = await store.change([userKey], ([row], put) => {
      if (!row || row.attempt !== input.attempt || row.emailKey !== emailKey || row.expires <= clock() || row.tries >= 5) expired();
      if (row.leaseUntil > clock()) inFlight();
      if (row.phase !== 'ready') expired();
      put(userKey, { ...row, requestId, phase: 'checking', leaseUntil: clock() + lease, tries: row.tries + 1 });
      return { verificationId: row.verificationId, occupied: row.occupied };
    });
    let proved = false;
    try {
      const receipt = await auth.verify(uid, challenge.verificationId, input.code);
      if (!receipt.verification_token) fail('INVALID_CODE', '邮箱验证码未通过验证');
      proved = true;
      if (challenge.occupied) occupied();
      // Only a verified target can reserve an address. A second UID cannot win a simultaneous bind.
      await store.change([userKey, emailKey], ([row, lock], put) => {
        if (row?.requestId !== requestId || row.expires <= clock()) expired();
        if (lock && lock.owner !== userKey && lock.leaseUntil > clock()) occupied();
        put(emailKey, { owner: userKey, requestId, leaseUntil: clock() + ttl + lease });
      });
      const before = await auth.me(bearer, uid);
      if (before.sub !== uid) fail('IDENTITY_MISMATCH', '登录账号已变更');
      if (!sameEmail(before, email)) await auth.setVerifiedContact(bearer, uid, email);
      const after = await auth.me(bearer, uid);
      if (after.sub !== uid || !sameEmail(after, email)) fail('BINDING_UNCONFIRMED', '云端尚未确认邮箱，请刷新账号状态');
      return status(after);
    } finally {
      await store.change([userKey], ([row], put) => {
        if (row?.requestId === requestId) {
          if (proved) put(userKey, null);
          else put(userKey, { ...row, phase: 'ready', leaseUntil: 0 });
        }
        // The email reservation outlives every already-issued challenge, including after a lost reply.
      });
    }
  };
}
module.exports = { createLink, fail, digest };
