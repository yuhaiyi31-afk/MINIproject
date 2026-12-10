'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(process.env.MESSAGE_API_SOURCE || require.resolve('../index'), 'utf8');

const item = { _id: 'pickup', publishType: 'service', status: 'active', ownerOpenId: 'seller', title: '机场接机', price: 20 };
const profile = { nickName: '用户', status: 'active', phoneBound: true, identityConfirmedAtMs: 1,
  avatarUrl: 'https://example.test/avatar', termsAcceptedVersion: 'v1', policiesAcceptedAtMs: 1 };
const id = 'conversation_' + crypto.createHash('sha256').update('pickup:buyer:seller').digest('hex').slice(0,40);
const thread = { _id: id, publicId: id, itemId: 'pickup', buyerOpenId: 'buyer', sellerOpenId: 'seller',
  itemType: 'service', messages: [], unreadForBuyer: 0, unreadForSeller: 0, updatedAtMs: 1 };
const incoming = { id: 'msg_app', senderOpenId: 'seller', senderRole: 'seller', text: '十点接机', createdAt: 2 };

function fixture(startWithThread) {
  let row = startWithThread ? structuredClone(thread) : null;
  let announce, resume;
  const reached = new Promise(resolve => { announce = resolve; });
  const release = new Promise(resolve => { resume = resolve; });
  let paused = false;
  async function pauseAfterSnapshot(active) {
    if (!active || paused) return;
    paused = true;
    announce();
    await release;
  }
  function collection(name) {
    if (name !== 'market_conversations') return { doc() { return { get: async () => ({ data: name === 'market_items' ? item : profile }) }; } };
    return {
      where() { return this; }, limit() { return this; },
      async get() {
        const data = row ? [structuredClone(row)] : [];
        await pauseAfterSnapshot(!startWithThread);
        return { data };
      },
      async add({data}) {
        if (row) throw new Error('duplicate primary key');
        row = structuredClone(data);
      },
      doc() {
        return {
          async get() {
            const data = structuredClone(row);
            await pauseAfterSnapshot(startWithThread && data);
            return { data };
          },
          async set({data}) { row = { ...structuredClone(data), _id:id }; },
          async update({data}) { Object.assign(row, structuredClone(data)); }
        };
      }
    };
  }
  const wx = { init(){}, getWXContext:()=>({OPENID:'buyer'}), database:()=>({collection,command:{}}) };
  const api = {};
  vm.runInNewContext(source, { exports:api,require:name => name === 'wx-server-sdk' ? wx : require(name) });
  return { ensure:()=>api.main({action:'ensureConversation',itemId:'pickup'}), reached,
    appReply() {
      row ||= structuredClone(thread);
      row.messages.push(incoming);
      row.unreadForBuyer++;
      row.lastMessage = incoming.text;
      row.updatedAtMs = 2;
      resume();
    },
    read:()=>row
  };
}

for (const existing of [true,false]) {
  test(existing ? 'opening an existing thread preserves a concurrent App reply' : 'two first opens cannot overwrite a reply in the winning thread', async () => {
    const f = fixture(existing);
    const open = f.ensure();
    await f.reached;
    f.appReply();
    const answer = await open;
    assert.equal(answer.ok,true);
    assert.equal(answer.conversation.id,id);
    assert.deepEqual(f.read().messages.map(row => row.id),[incoming.id]);
    assert.equal(f.read().unreadForBuyer,1);
    assert.equal(f.read().lastMessage,incoming.text);
    assert.equal(f.read().updatedAtMs,2);
  });
}
