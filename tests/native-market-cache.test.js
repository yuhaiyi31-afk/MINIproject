'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function device() {
  let profile = null;
  const calls = [], oldStorageReads = [], writes = [];
  const app = { sessionVersion: 0, isCurrentSession: version => version === app.sessionVersion && !!profile };
  const wx = {
    getStorageSync(key) {
      if (key === 'userInfo') return profile;
      oldStorageReads.push(key);
      return { savedAt: Date.now(), value: { title: 'Old persisted private data' } };
    },
    setStorageSync(key) { writes.push(key); },
    cloud: { uploadFile() {}, callFunction({ data }) {
      return new Promise(resolve => calls.push({
        data, respond: response => resolve({ result: { ok: true, ...response } })
      }));
    } }
  };
  const mod = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../utils/market-cloud.js'), 'utf8'), {
    wx, getApp: () => app, module: mod, require: id => require(path.join(__dirname, '../utils', id))
  });
  return { api: mod.exports, calls, oldStorageReads, writes,
    login(name) { profile = { nickName: name, cloudSynced: true, phoneBound: true, identityConfirmed: true, avatarUrl: 'cloud://avatar' }; },
    logout() { app.sessionVersion++; profile = null; }
  };
}
const post = title => ({ _id: 'same-item', title, price: 5 });

test('owner-only edit details never enter the public cache and session-sensitive reads stay in memory', async () => {
  const d = device(); d.login('Owner');
  const owned = d.api.getOwnedItem('same-item');
  d.calls[0].respond({ item: { ...post('Edit'), privateContact: 'owner-only' } });
  assert.equal((await owned).privateContact, 'owner-only');
  const product = d.api.getItem('same-item');
  assert.equal(d.calls[1].data.action, 'get');
  d.calls[1].respond({ item: post('Public') });
  assert.equal((await product).privateContact, undefined);
  assert.equal((await d.api.getItem('same-item')).title, 'Public');
  const favorite = d.api.isFavorited('same-item');
  d.calls[2].respond({ favorited: true });
  assert.equal(await favorite, true);
  assert.equal(await d.api.isFavorited('same-item'), true);
  d.logout(); d.login('Other');
  const otherProduct = d.api.getItem('same-item'), otherFavorite = d.api.isFavorited('same-item');
  d.calls[3].respond({ item: post('Other visibility') });
  d.calls[4].respond({ favorited: false });
  assert.equal((await otherProduct).title, 'Other visibility');
  assert.equal(await otherFavorite, false);
  assert.deepEqual(d.oldStorageReads, []);
  assert.deepEqual(d.writes, []);
});

test('list, category and services share requests only inside one session and discard late caller-specific feeds', async () => {
  for (const [load, read] of [
    [api => api.listItems(0, 12), api => api.getCachedItems(0, 12)],
    [api => api.browseItems({ region: 'A' }, 0, 6), api => api.getCachedBrowse({ region: 'A' }, 0, 6)],
    [api => api.listServices('租房', 0, 5), api => api.getCachedServices('租房', 0, 5)]
  ]) {
    const d = device(); d.login('Old');
    const old = load(d.api), oldAgain = load(d.api);
    assert.equal(d.calls.length, 1);
    d.logout(); d.login('New');
    assert.equal(read(d.api), null);
    const current = load(d.api);
    const discarded = Promise.all([assert.rejects(old, /账号已变更/), assert.rejects(oldAgain, /账号已变更/)]);
    d.calls[0].respond({ items: [post('Blocked for current viewer')] });
    await discarded;
    assert.equal(read(d.api), null);
    const currentAgain = load(d.api);
    assert.equal(d.calls.length, 2);
    d.calls[1].respond({ items: [post('Visible to current viewer')] });
    assert.equal((await current).items[0].title, 'Visible to current viewer');
    assert.equal(await currentAgain, await current);
    assert.equal(read(d.api).items[0].title, 'Visible to current viewer');
  }
});

test('public browsing, login and logout each see their own detail results', async () => {
  const d = device();
  const guest = d.api.getItem('same-item');
  d.calls[0].respond({ item: post('Visitor') });
  assert.equal((await guest).title, 'Visitor');
  d.login('Returning');
  const privateDetail = d.api.getItem('same-item'), owned = d.api.getOwnedItem('same-item');
  d.logout();
  const backToPublic = d.api.getItem('same-item');
  const discarded = Promise.all([assert.rejects(privateDetail, /账号已变更/), assert.rejects(owned, /账号已变更/)]);
  d.calls[3].respond({ item: post('Current visitor') });
  assert.equal((await backToPublic).title, 'Current visitor');
  d.calls[1].respond({ item: post('Prior viewer') }); d.calls[2].respond({ item: post('Prior owner') });
  await discarded;
  assert.equal((await d.api.getItem('same-item')).title, 'Current visitor');
  assert.equal(d.calls.length, 4);
});

test('a server refresh that removes visibility evicts the prior product detail', async () => {
  const d = device();
  d.login('Buyer');
  const visible = d.api.getItem('same-item');
  d.calls[0].respond({ item: post('Before seller unlists it') });
  await visible;
  const refreshed = d.api.getItem('same-item', { forceRefresh: true });
  d.calls[1].respond({ item: null });
  assert.equal(await refreshed, null);
  const reopened = d.api.getItem('same-item');
  assert.equal(d.calls.length, 3);
  d.calls[2].respond({ item: null });
  assert.equal(await reopened, null);
});
