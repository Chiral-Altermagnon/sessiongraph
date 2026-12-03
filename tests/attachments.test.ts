import test from 'node:test';
import assert from 'node:assert/strict';
import { recordedAttachments } from '../server/adapters/attachments';
import { conversationMessage, googleMessage } from '../server/adapters/local-messages';
import { SessionGraphStore } from '../server/store';
import { LibraryService } from '../server/library-service';
import { blankSession } from '../server/adapters/common';

test('shared media formats preserve inline bytes and references across Claude, OpenAI, Pi and Google parts', () => {
  for (const content of [
    [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AQID' } }],
    [{ type: 'input_image', image_url: 'data:image/png;base64,AQID' }],
    [{ type: 'image', mimeType: 'image/png', data: 'AQID' }],
  ]) {
    const m = conversationMessage({ id: 'm', role: 'user', content }, 'm');
    assert.equal(m.attachments?.[0].mime, 'image/png');
    assert.equal(m.attachments?.[0].data, 'AQID');
  }
  assert.equal(googleMessage({ role: 'user', content: [{ inlineData: { mimeType: 'image/png', data: 'AQID' } }] }, 'm').attachments?.[0].data, 'AQID');
  assert.deepEqual(recordedAttachments([{ type: 'image_url', image_url: { url: 'https://example.com/image.png' } }])?.[0].uri, 'https://example.com/image.png');
});

test('attachment opt-in invalidates import metadata and staging leaves adapter-owned bytes reusable', () => {
  const store = new SessionGraphStore(':memory:'), service = new LibraryService(store, []);
  try {
    const candidate = { session: blankSession('test', 'media'), revision: 'r', locator: {} };
    const message = conversationMessage({ id: 'm', role: 'user', content: [{ type: 'image', data: 'AQID', mimeType: 'image/png' }] }, 'm');
    store.upsert(candidate); store.replace(candidate, [message], false);
    assert.equal(service.attachmentStorage().blobs, 0);
    assert.equal(message.attachments?.[0].data, 'AQID');
    service.attachmentStorage(true);
    assert.equal(store.getSession(candidate.session.id)?.importVersion, undefined);
    store.replace(candidate, [message], false);
    assert.deepEqual(service.attachmentStorage(), { store: true, blobs: 1, bytes: 3 });
  } finally { service.close(); }
});
