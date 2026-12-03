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
function verifiedEmail(profile) {
  if (!profile.email) return false;
  if (typeof profile.email_verified === 'boolean') return profile.email_verified;
  return Array.isArray(profile.providers) && profile.providers.some(p =>
    p.id === 'email' && typeof p.provider_user_id === 'string' &&
    p.provider_user_id.toLowerCase() === profile.email.toLowerCase());
}
function status(profile, emailDeliveryEnabled, loginProved = false) {
  const email = profile.email || '';
  const at = email.indexOf('@');
  return { userId: profile.sub, emailAvailable: true, emailDeliveryEnabled, emailLinked: verifiedEmail(profile) || loginProved,
    maskedEmail: at > 0 ? email.slice(0, 1) + '***' + email.slice(at) : '' };
}
function sameEmail(profile, email) {
  if (!profile.email) return false;
  if (String(profile.email).toLowerCase() !== email) fail('ACCOUNT_CONFLICT', '当前账号已登记其他邮箱，无法覆盖');
  return verifiedEmail(profile);
}
const expired = () => fail('CHALLENGE_EXPIRED', '验证码已失效，请重新发送');
const occupied = () => fail('ACCOUNT_CONFLICT', '这个邮箱已关联其他账号，无法绑定');
const inFlight = () => fail('BINDING_BUSY', '上一条绑定请求正在处理，请稍后刷新');

function createLink({ auth, store, emailDeliveryEnabled = false, publishableKey = '', environmentId = '',
  originalAppId = 'wx8ddcae156fbdc583', clock = Date.now, random = () => randomBytes(18).toString('hex') }) {
  return async function handle(input, caller) {
    const native = Boolean(caller.openId || caller.appId);
    if (native || ['prepareWechat', 'verifyWechat'].includes(input.action) || input.nativeAccessToken != null) {
      // The request body can never provide the mini-program identity.
      if (!caller.openId || caller.appId !== originalAppId) fail('AUTH_REQUIRED', '请在原微信小程序中重新核验');
    }
    if (input.action === 'prepareWechat') {
      if (!await store.hasOriginal(caller.openId)) fail('ORIGINAL_ACCOUNT_REQUIRED', '未找到原微信账号。请用已绑定邮箱或原用户名登录');
      if (!publishableKey || !environmentId) fail('AUTH_UNAVAILABLE', '账号服务尚未配置');
      return { publishableKey, environmentId };
    }
    if (input.action === 'openWechat') fail('AUTH_REQUIRED', '请更新到新版小程序后重新核验微信身份');
    const bearer = native ? input.nativeAccessToken : caller.accessToken;
    if (typeof bearer !== 'string' || !bearer || bearer.length > 8192) fail('AUTH_REQUIRED', '登录已过期，请重新登录');
    // Every native request rechecks both signed CloudBase identity and the original
    // WeChat invocation. A bearer belonging to a different WeChat user cannot bind.
    const [profile, nativeOriginal] = await Promise.all([auth.me(bearer), native ? store.hasOriginal(caller.openId) : false]);
    const uid = profile.sub;
    if (!uid || typeof uid !== 'string') fail('AUTH_REQUIRED', '无法核对账号编号');
    const legacy = Array.isArray(profile.providers) && profile.providers.find(p =>
      p.id === originalAppId && typeof p.provider_user_id === 'string' && p.provider_user_id);
    if (native && (!nativeOriginal || legacy?.provider_user_id !== caller.openId)) {
      fail('IDENTITY_MISMATCH', '微信身份和原账号不一致，请重新进入');
    }
    const hasOriginal = native ? nativeOriginal : legacy && await store.hasOriginal(legacy.provider_user_id);
    const receiptKey = 'r-' + digest(uid);
    const legacyKey = hasOriginal ? digest(originalAppId + ':' + legacy.provider_user_id) : '';
    const loadStatus = async p => {
      const out = status(p, emailDeliveryEnabled);
      // Some CloudBase environments return the saved email but no verification
      // flag or email provider on user/me. A saved string alone isn't proof.
      if (!out.emailLinked && p.email && p.email_verified == null && legacyKey) {
        const receipt = await store.read(receiptKey);
        if (receipt?.kind === 'email-login-receipt' && receipt.legacyKey === legacyKey &&
            receipt.emailKey === digest(p.email.toLowerCase())) return status(p, emailDeliveryEnabled, true);
        out.emailPending = true;
      }
      return out;
    };
    if (input.action === 'status' || input.action === 'verifyWechat') return loadStatus(profile);
    const emailLogin = input.action === 'emailLoginBegin' || input.action === 'emailLoginFinish';
    const userKey = (emailLogin ? 'l-' : 'u-') + digest(uid);
    if (input.action === 'captcha') return { ...await auth.captcha(uid), userId: uid };
    if (input.action === 'verifyCaptcha') return { ...await auth.verifyCaptcha(uid, input.token, input.answer), userId: uid };
    if (!emailLogin && !['begin', 'finish'].includes(input.action)) fail('INVALID_ACTION', '不支持的账号操作');
    const startsChallenge = input.action === 'begin' || input.action === 'emailLoginBegin';
    if (startsChallenge && !emailDeliveryEnabled) fail('EMAIL_DELIVERY_DISABLED', '邮箱验证码发送暂未开放');
    const email = emailOf(input.email);
    const current = await loadStatus(profile);
    if (emailLogin) {
      if (!hasOriginal || !current.emailLinked || profile.email.toLowerCase() !== email) {
        fail('IDENTITY_MISMATCH', '请使用当前微信账号已验证的邮箱');
      }
    } else {
      sameEmail(profile, email); // Preserve the no-overwrite check for another address.
      if (current.emailLinked) return current;
    }
    const confirmLogin = !emailLogin && native && current.emailPending === true;
    const emailKey = 'e-' + digest(email);
    if (startsChallenge) {
      const attempt = random();
      // Reserve before sending so a concurrent/stale response cannot replace a newer attempt.
      await store.change([userKey], ([last], put) => {
        if (last?.leaseUntil > clock()) inFlight();
        put(userKey, { attempt, emailKey, phase: 'sending', leaseUntil: clock() + lease, expires: clock() + ttl });
      });
      try {
        const sent = emailLogin || confirmLogin ? await auth.sendLogin(uid, email, input.captchaToken)
          : await auth.send(bearer, uid, email, input.captchaToken);
        if (!sent.verification_id) fail('AUTH_UNAVAILABLE', '邮箱服务未返回验证码请求编号');
        if (confirmLogin && sent.is_user !== true) fail('BINDING_UNCONFIRMED', '云端还未将此邮箱识别为登录账号，请稍后刷新');
        await store.change([userKey], ([row], put) => {
          if (row?.attempt !== attempt) expired();
          put(userKey, { attempt, emailKey, verificationId: sent.verification_id, confirmLogin,
            occupied: sent.is_user === true && !profile.email, phase: 'ready', tries: 0, expires: clock() + ttl });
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
      return { verificationId: row.verificationId, occupied: row.occupied, confirmLogin: row.confirmLogin === true };
    });
    let proved = false;
    try {
      const receipt = await auth.verify(uid, challenge.verificationId, input.code);
      if (!receipt.verification_token) fail('INVALID_CODE', '邮箱验证码未通过验证');
      proved = true;
      if (emailLogin || challenge.confirmLogin) {
        if (challenge.confirmLogin && !confirmLogin) fail('IDENTITY_MISMATCH', '邮箱或原微信账号状态已变化，请重新核对');
        // This grant only signs an existing address in. Never register an email
        // here or return credentials for a different original WeChat user.
        const signed = await auth.signIn(uid, receipt.verification_token);
        if (!signed.access_token || signed.sub !== uid) fail('IDENTITY_MISMATCH', '邮箱登录的账号与原微信账号不一致');
        const owner = await auth.me(signed.access_token, uid);
        if (owner.sub !== uid || !owner.email || owner.email.toLowerCase() !== email ||
            !owner.providers?.some(p => p.id === originalAppId && p.provider_user_id === legacy.provider_user_id)) {
          fail('IDENTITY_MISMATCH', '邮箱与原微信账号未能核对');
        }
        if (owner.email_verified === false) fail('BINDING_UNCONFIRMED', '云端尚未确认这个邮箱的登录状态');
        if (challenge.confirmLogin) {
          // Keep only an account/provider-bound hash of the confirmed address.
          // No OTP, credential, email plaintext or business record is stored.
          if (!verifiedEmail(owner)) await store.change([receiptKey], (_, put) => {
            put(receiptKey, { kind: 'email-login-receipt', emailKey: digest(email), legacyKey, verifiedAt: clock() });
          });
          return status(owner, emailDeliveryEnabled, true);
        }
        if (!(await loadStatus(owner)).emailLinked) fail('BINDING_UNCONFIRMED', '云端尚未确认这个邮箱的登录状态');
        return { userId: uid, emailLoginVerified: true };
      }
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
      if (after.sub !== uid || !after.email || after.email.toLowerCase() !== email) {
        fail('BINDING_UNCONFIRMED', '云端尚未确认邮箱，请刷新账号状态');
      }
      const bound = await loadStatus(after);
      if (!bound.emailLinked && !bound.emailPending) fail('BINDING_UNCONFIRMED', '云端尚未确认邮箱，请刷新账号状态');
      return bound;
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
