import assert from 'node:assert/strict';
import test from 'node:test';

import { extractTexts } from '../src/core/adb.js';

const SAMPLE = `<?xml version='1.0' encoding='UTF-8'?>
<hierarchy rotation="0">
  <node class="android.widget.FrameLayout" resource-id="" text="" content-desc="" />
  <node class="android.widget.TextView" resource-id="com.android.settings:id/title" text="Network &amp; internet" content-desc="" />
  <node class="android.widget.TextView" resource-id="com.android.settings:id/summary" text="Wi-Fi, mobile" content-desc="" />
  <node class="android.widget.ImageButton" resource-id="" text="" content-desc="Search settings" />
  <node class="android.widget.TextView" resource-id="" text="Wi-Fi, mobile" content-desc="" />
</hierarchy>`;

test('extractTexts mengambil text, content-desc, dan resource-id', () => {
  const texts = extractTexts(SAMPLE);
  assert.ok(texts.includes('Network &amp; internet'));
  assert.ok(texts.includes('Search settings'));
  assert.ok(texts.includes('com.android.settings:id/title'));
});

test('extractTexts membuang duplikat dan nilai kosong', () => {
  const texts = extractTexts(SAMPLE);
  assert.equal(texts.filter((value) => value === 'Wi-Fi, mobile').length, 1);
  assert.ok(texts.every((value) => value.trim().length > 0));
});

test('extractTexts aman untuk input tidak valid', () => {
  assert.deepEqual(extractTexts(''), []);
  assert.deepEqual(extractTexts(null), []);
  assert.deepEqual(extractTexts('<hierarchy></hierarchy>'), []);
});
