'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

test('launch and account restoration preserve local history without claiming its listings or favorites', async () => {
  // These historic cache formats do not identify the account that created them.
  const original = {
    marketItems: [{ id: 'legacy-item' }],
    publishedItems: [{ id: 'old-draft', title: 'Desk' }],
    favorites: [{ id: 'other-sellers-item' }],
    chatConversations: [{ id: 'old-conversation', messages: ['prior history'] }],
    messageNotifications: [{ id: 'old-message' }]
  };
  const storage = new Map(Object.entries(structuredClone(original)));
  const timers = [], calls = [];
  const wx = {
    cloud: { init() {} },
    getStorageSync: key => storage.get(key),
    setStorageSync: (key, value) => storage.set(key, value),
    removeStorageSync: key => storage.delete(key)
  };
  const users = {
    storeProfile(profile) { storage.set('userInfo', profile); return profile; },
    isSignedIn: u => !!u, hasAcceptedPolicies: u => !!u
  };
  const market = {
    async saveItem() { calls.push('publish'); },
    async toggleFavorite() { calls.push('favorite'); },
    async dedupeMine() { calls.push('delete duplicates'); return 0; },
    async repairMineTemporaryMedia() { calls.push('repair owned media'); return { failed: 0, repaired: 0 }; }
  };
  let app;
  vm.runInNewContext(readFileSync(join(__dirname, '../app.js'), 'utf8'), {
    wx, App(instance) { app = instance; }, setTimeout(callback) { timers.push(callback); },
    require(name) { return { './utils/i18n.js': { getLang: () => 'zh-CN' }, './utils/user-cloud.js': users, './utils/market-cloud.js': market }[name]; }
  });
  app.onLaunch();
  while (timers.length) await timers.shift()();
  app.acceptCloudProfile({ nickName: 'Current owner' }, true);
  while (timers.length) await timers.shift()();
  for (const [key, value] of Object.entries(original)) assert.deepEqual(storage.get(key), value, key);
  assert.deepEqual(calls, ['repair owned media']);
});
