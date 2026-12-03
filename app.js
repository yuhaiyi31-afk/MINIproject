const i18n = require('./utils/i18n.js');
const userCloud = require('./utils/user-cloud.js');
const marketCloud = require('./utils/market-cloud.js');

const CLOUD_ENV_ID = 'cloud1-d9glh048lb56b8a00';
const PROFILE_SYNC_KEY = 'userProfileSyncedAtV2';
const PROFILE_SYNC_INTERVAL = 3 * 60 * 60 * 1000;

App({
  sessionVersion: 0,
  onLaunch() {
    // 初始化语言
    const lang = i18n.getLang();
    if (wx.cloud) {
      wx.cloud.init({ env: CLOUD_ENV_ID, traceUser: true });
      this.globalData.cloudReady = true;
      const version = this.sessionVersion;
      setTimeout(() => {
        if (this.isCurrentSession(version)) this.syncUserProfile();
      }, 2000);
    }
  },
  onShow() {
    setTimeout(() => this.enforceIdentityGate(), 80);
    setTimeout(() => this.enforceIdentityGate(), 600);
  },
  globalData: {
    userInfo: null,
    lang: 'zh-CN',
    cloudReady: false,
    marketNeedsRefresh: false,
    serviceNeedsRefresh: false
  },
  i18n: i18n,

  isCurrentSession(version) {
    return version === this.sessionVersion && !wx.getStorageSync('userSessionDisabled');
  },

  endSession() {
    this.sessionVersion++;
    this._profileSyncPromise = null;
    this._maintenanceVersion = null;
    this._profileSyncedAt = 0;
    this.globalData.userInfo = null;
    wx.setStorageSync('userSessionDisabled', true);
    wx.removeStorageSync('userInfo');
    wx.removeStorageSync(PROFILE_SYNC_KEY);
    wx.removeStorageSync('mineStatsCacheV1');
  },

  enforceIdentityGate() {
    const localUser = wx.getStorageSync('userInfo') || null;
    const sessionDisabled = !!wx.getStorageSync('userSessionDisabled');
    if (!sessionDisabled && userCloud.isSignedIn(localUser) && userCloud.hasAcceptedPolicies(localUser)) return true;
    const pages = getCurrentPages();
    const current = pages && pages.length ? pages[pages.length - 1] : null;
    const route = current && current.route || '';
    if (!route || route === 'pages/auth/index' ||
        (route === 'pages/mine/email-link/index' && current.options?.mode === 'login')) return false;
    const options = current.options || {};
    const query = Object.keys(options).map(key => (
      `${encodeURIComponent(key)}=${encodeURIComponent(options[key])}`
    )).join('&');
    wx.setStorageSync('postLoginRouteV1', `/${route}${query ? `?${query}` : ''}`);
    wx.reLaunch({ url: '/pages/auth/index' });
    return false;
  },

  async syncUserProfile() {
    const version = this.sessionVersion;
    if (!this.isCurrentSession(version)) return null;
    const cachedUser = wx.getStorageSync('userInfo') || null;
    // A fresh or signed-out installation must choose a login method before
    // background profile sync can restore a native session on its own.
    if (!cachedUser) return null;
    const lastSyncedAt = Number(this._profileSyncedAt || wx.getStorageSync(PROFILE_SYNC_KEY)) || 0;
    if (userCloud.isSignedIn(cachedUser) && userCloud.hasAcceptedPolicies(cachedUser) && lastSyncedAt && Date.now() - lastSyncedAt < PROFILE_SYNC_INTERVAL) {
      this.globalData.userInfo = cachedUser;
      this.scheduleMaintenance();
      return cachedUser;
    }
    if (!this._profileSyncPromise) {
      this._profileSyncPromise = (async () => {
        try {
          let profile = await userCloud.getProfile();
          if (!this.isCurrentSession(version)) return null;
          const localUser = wx.getStorageSync('userInfo') || {};
          if (profile && profile.identityConfirmed && userCloud.isTemporaryPath(profile.avatarUrl) && localUser.nickName && localUser.avatarUrl) {
            profile = await userCloud.saveProfile({
              nickName: profile.nickName || localUser.nickName,
              avatarUrl: localUser.avatarUrl
            }, version);
          }
          if (!profile && localUser.identityConfirmed && localUser.phoneBound && localUser.nickName && localUser.avatarUrl) {
            profile = await userCloud.saveProfile(localUser, version);
          }
          if (!this.isCurrentSession(version)) return null;
          if (profile) {
            this.acceptCloudProfile(profile);
          }
          return profile;
        } catch (error) {
          return null;
        }
      })();
    }
    const pending = this._profileSyncPromise;
    try { return await pending; }
    finally { if (this._profileSyncPromise === pending) this._profileSyncPromise = null; }
  },

  acceptCloudProfile(profile, force) {
    if (!profile) return null;
    const current = wx.getStorageSync('userInfo') || null;
    const currentUpdatedAt = Number(current && current.updatedAtMs) || 0;
    const incomingUpdatedAt = Number(profile.updatedAtMs) || 0;
    if (!force && current && currentUpdatedAt > incomingUpdatedAt) {
      this.globalData.userInfo = current;
      return current;
    }
    const stored = userCloud.storeProfile(profile);
    this.globalData.userInfo = stored;
    this._profileSyncedAt = Date.now();
    wx.setStorageSync(PROFILE_SYNC_KEY, this._profileSyncedAt);
    if (userCloud.isSignedIn(stored) && userCloud.hasAcceptedPolicies(stored)) this.scheduleMaintenance();
    return stored;
  },

  scheduleMaintenance() {
    const version = this.sessionVersion;
    if (this._maintenanceVersion === version) return;
    // Old local listing and favorite caches have no verified owner. Signing in
    // must not publish them or deduplicate existing listings and their photos.
    if (wx.getStorageSync('temporaryCloudMediaMigrationV1')) return;
    this._maintenanceVersion = version;
    setTimeout(async () => {
      try {
        if (this.isCurrentSession(version)) await this.repairTemporaryCloudMedia(version);
      } finally {
        if (this._maintenanceVersion === version) this._maintenanceVersion = null;
      }
    }, 4000);
  },

  async repairTemporaryCloudMedia(version) {
    const migrationKey = 'temporaryCloudMediaMigrationV1';
    if (wx.getStorageSync(migrationKey)) return { done: true };
    try {
      const result = await marketCloud.repairMineTemporaryMedia();
      if (!this.isCurrentSession(version)) return { done: false };
      if (!result.failed) wx.setStorageSync(migrationKey, true);
      if (result.repaired) {
        this.globalData.marketNeedsRefresh = true;
        this.globalData.serviceNeedsRefresh = true;
      }
      return { done: !result.failed };
    } catch (error) { return { done: false }; }
  },

  // 全局轻触感反馈（供各处调用）
  tapVibrate() {
    try { wx.vibrateShort({ type: 'light' }); } catch (e) { /* 忽略不支持的情况 */ }
  }
});
