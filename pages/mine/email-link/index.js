const userCloud = require('../../../utils/user-cloud');
const functionName = 'secondhand-email-link';
const endpoint = 'https://cloud1-d9glh048lb56b8a00.api.tcloudbasegateway.com/v1/functions/' + functionName;
function unpack(raw) {
  let value = raw?.Response?.Result ?? raw?.result ?? raw;
  if (typeof value === 'string') value = JSON.parse(value);
  if (value?.ok !== true) throw Object.assign(new Error(value?.error?.message || '邮箱绑定服务暂不可用'), { code: value?.error?.code });
  return value.data;
}
const initial = () => ({ userId: '', email: '', code: '', attempt: '', emailLinked: false, maskedEmail: '',
  busy: false, notice: '', error: '', captchaToken: '', captchaImage: '', captchaAnswer: '' });

Page({
  data: { ...initial(), loginMode: false },
  onLoad(options) {
    const loginMode = options?.mode === 'login';
    this.setData({ loginMode });
    if (loginMode) wx.setNavigationBarTitle({ title: '邮箱登录' });
  },
  onShow() {
    this._epoch = (this._epoch || 0) + 1;
    if (this._suspended) return this.open();
  },
  onHide() {
    // Checking the mailbox backgrounds WeChat. Restore the attempt only after
    // the native account has been proved again, never for a different subject.
    if (this.data.userId) this._suspended = { userId: this.data.userId, email: this.data.email, attempt: this.data.attempt };
    this.forget();
  },
  onUnload() { this._suspended = null; this.forget(); },
  forget() { this._epoch++; this._access = ''; this._verifiedAccess = ''; this.setData(initial()); },
  input(e) {
    const key = e.currentTarget.dataset.key;
    if (['email', 'code', 'captchaAnswer'].includes(key)) this.setData({ [key]: e.detail.value });
  },
  async run(operation) {
    if (this.data.busy) return;
    const epoch = this._epoch;
    this.setData({ busy: true, error: '', notice: '' });
    try {
      const patch = await operation();
      if (epoch === this._epoch && patch) this.setData(patch);
    } catch (error) {
      if (epoch !== this._epoch) return;
      if (error.code === 'AUTH_REQUIRED') {
        this._access = '';
        this.setData(initial());
      }
      this.setData({ error: error.message || '暂时无法连接，请稍后重试' });
    } finally { if (epoch === this._epoch) this.setData({ busy: false }); }
  },
  open() {
    const epoch = this._epoch;
    return this.run(async () => {
      if (!this.data.loginMode && (wx.getStorageSync('userSessionDisabled') || !userCloud.isSignedIn(wx.getStorageSync('userInfo')))) {
        throw new Error('请用原微信账号重新登录');
      }
      const { code } = await wx.login();
      if (epoch !== this._epoch) return;
      const { result } = await wx.cloud.callFunction({ name: functionName, data: { action: 'openWechat', code } });
      const account = unpack(result);
      if (epoch !== this._epoch) return;
      if (!account.userId || !account.accessToken) throw new Error('云端未能核对当前微信身份');
      this._access = account.accessToken;
      const suspended = this._suspended;
      this._suspended = null;
      const restore = suspended?.userId === account.userId && (this.data.loginMode || !account.emailLinked);
      return { userId: account.userId, emailLinked: account.emailLinked === true, maskedEmail: account.maskedEmail,
        email: restore ? suspended.email : '', attempt: restore ? suspended.attempt : '' };
    });
  },
  async request(action, payload = {}) {
    const token = this._access, uid = this.data.userId;
    if (!uid || !token) throw new Error('请先核验微信身份');
    const raw = await new Promise((resolve, reject) => wx.request({ url: endpoint, method: 'POST',
      header: { Authorization: 'Bearer ' + token }, data: { ...payload, action },
      success: r => resolve(r.data), fail: () => reject(new Error('无法连接账号服务，请检查网络')) }));
    const account = unpack(raw);
    if (this._access !== token || account.userId !== uid) throw new Error('登录账号已变更，请重新核验');
    return account;
  },
  send() {
    return this.run(async () => {
      const email = this.data.email.trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('请输入有效的邮箱地址');
      try {
        let captchaToken = '';
        if (this.data.captchaToken) {
          const solved = await this.request('verifyCaptcha', { token: this.data.captchaToken, answer: this.data.captchaAnswer.trim() });
          captchaToken = solved.captcha_token;
          if (!captchaToken) throw new Error('图形验证未通过');
        }
        const result = await this.request(this.data.loginMode ? 'emailLoginBegin' : 'begin', { email, captchaToken });
        if (!this.data.loginMode && result.emailLinked) return { emailLinked: true, maskedEmail: result.maskedEmail };
        if (!result.attempt) throw new Error('未收到验证码请求编号');
        return { attempt: result.attempt, captchaToken: '', captchaImage: '', captchaAnswer: '', notice: '验证码已发送，请查收邮件' };
      } catch (e) {
        if (e.code !== 'captcha_required' && e.code !== 'captcha_invalid') throw e;
        return this.captcha();
      }
    });
  },
  async captcha() {
    const r = await this.request('captcha');
    if (!r.token || !(r.data || r.image_base64)) throw new Error('安全验证图片未加载，请重试');
    return { captchaToken: r.token, captchaImage: r.data || r.image_base64, captchaAnswer: '', notice: '请先输入图中的字符' };
  },
  reloadCaptcha() { return this.run(() => this.captcha()); },
  changeEmail() {
    if (this.data.busy) return;
    this._verifiedAccess = '';
    this.setData({ attempt: '', code: '', captchaToken: '', captchaImage: '', captchaAnswer: '', error: '', notice: '' });
  },
  finish() {
    return this.run(async () => {
      const { email, code, attempt } = this.data;
      if (this.data.loginMode) {
        const token = this._access;
        const epoch = this._epoch;
        if (!token || !attempt) throw new Error('请先核验身份并发送验证码');
        if (this._verifiedAccess !== token) {
          const verified = await this.request('emailLoginFinish', { email: email.trim(), code, attempt });
          if (verified.emailLoginVerified !== true) throw new Error('邮箱登录未获确认，请重新验证');
          this._verifiedAccess = token;
        }
        // dashboard.profile is a fresh, read-only projection for the current
        // WeChat caller. user-api.get may create or update internal-test profiles.
        const { profile } = await userCloud.getDashboard();
        if (epoch !== this._epoch || this._access !== token) return;
        if (!profile || profile.accountStatus !== 'active') throw new Error('原微信账号不可用，请检查账号状态');
        if (!userCloud.isSignedIn({ ...profile, cloudSynced: true })) throw new Error('原微信资料尚未完成，请返回并通过微信登录补全资料');
        getApp().acceptCloudProfile(profile, true);
        wx.removeStorageSync('userSessionDisabled');
        // Let the existing entry enforce consent and the post-login destination.
        wx.reLaunch({ url: '/pages/auth/index' });
        return;
      }
      const result = await this.request('finish', { email: email.trim(), code, attempt });
      if (result.emailLinked !== true) throw new Error('云端尚未确认邮箱，请刷新绑定状态');
      return { emailLinked: true, maskedEmail: result.maskedEmail, email: '', code: '', attempt: '',
        notice: '绑定成功。现在可以在 iPhone 和 Android 用这个邮箱登录。' };
    });
  },
  refresh() {
    return this.run(async () => {
      const r = await this.request('status');
      return { emailLinked: r.emailLinked === true, maskedEmail: r.maskedEmail };
    });
  }
});
