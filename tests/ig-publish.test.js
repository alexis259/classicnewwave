// Run with: node --test tests/*.test.js
// Instagram publishing: transient "Media ID is not available" is retried, the
// feed post's id is never lost to a story failure, and auto-post-ig no longer
// trusts a bare ig_posted flag (Dec 18: flag set, no post, 8am run skipped).
process.env.SUPABASE_URL = 'http://sb.test';
process.env.SUPABASE_SERVICE_KEY = 'sk';
process.env.META_IG_USER_ID = '1';
process.env.META_PAGE_ACCESS_TOKEN = 't';
process.env.ADMIN_PW = 'pw';
process.env.URL = 'http://site.test';
const test = require('node:test');
const assert = require('node:assert/strict');
const pub = require('../netlify/functions/ig-publish.js');

const noSleep = async () => {};
const OPTS = { sleep: noSleep, settleMs: 0 };
const json = (b) => ({ ok: true, status: 200, json: async () => b, text: async () => JSON.stringify(b) });

// A fake Meta. `publishFailures` = how many media_publish calls fail first.
function fakeMeta({ publishFailures = 0, failMessage = 'Media ID is not available', storyFails = false } = {}) {
  const calls = { containers: 0, publishes: 0, log: [] };
  let failsLeft = publishFailures;
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('/media_publish')) {
      calls.publishes++;
      const id = new URLSearchParams(opts.body).get('creation_id');
      calls.log.push(['publish', id]);
      if (storyFails && id.startsWith('story')) return json({ error: { message: 'Story exploded', code: 1 } });
      if (failsLeft > 0) { failsLeft--; const transient = /not available/.test(failMessage);
        return json({ error: { message: failMessage, code: transient ? 9007 : 190, ...(transient ? { error_subcode: 2207027 } : {}), fbtrace_id: 'TRACE1' } }); }
      return json({ id: 'post-' + id });
    }
    if (u.includes('/media')) {
      calls.containers++;
      const p = new URLSearchParams(opts.body);
      const id = (p.get('media_type') === 'STORIES' ? 'story' : 'c') + calls.containers;
      calls.log.push(['create', id]);
      return json({ id });
    }
    if (u.includes('status_code')) return json({ status_code: 'FINISHED' });
    throw new Error('unexpected ' + u);
  };
  return calls;
}

const daily = { templateType: 'daily', feedImageUrl: 'f', slide2Url: 's2', storyImageUrl: 'st', caption: 'cap' };

test('"Media ID is not available" is retried and the post goes out', async () => {
  const calls = fakeMeta({ publishFailures: 2 });
  const out = await pub.publishDaily(daily, OPTS);
  assert.match(out.feedPostId, /^post-/);
  assert.equal(calls.publishes, 4, '2 failed + 1 ok feed publish, plus the story');
});

test('if the publish keeps failing, the containers are rebuilt once and it goes through', async () => {
  // 5 failures = the first build's 1 try + 4 retries; the rebuilt container then succeeds.
  const calls = fakeMeta({ publishFailures: 5 });
  const out = await pub.publishDaily(daily, OPTS);
  assert.match(out.feedPostId, /^post-/);
  // 2 items + carousel + (rebuild) 2 items + carousel + story = 7 containers
  assert.equal(calls.containers, 7);
});

test('a permanent failure still fails, after exactly one rebuild, with the step and trace in the error', async () => {
  fakeMeta({ publishFailures: 99 });
  await assert.rejects(() => pub.publishDaily(daily, OPTS), (e) => {
    assert.ok(e instanceof pub.MetaError);
    assert.equal(e.step, 'publish');
    assert.equal(e.subcode, 2207027);
    assert.equal(e.fbtrace, 'TRACE1');
    assert.match(pub.describeError(e), /publish: .*Media ID is not available.*trace TRACE1/);
    return true;
  });
});

test('an error that is not transient is not retried', async () => {
  const calls = fakeMeta({ publishFailures: 99, failMessage: 'Invalid OAuth access token' });
  await assert.rejects(() => pub.publishDaily(daily, OPTS), /Invalid OAuth/);
  assert.equal(calls.publishes, 1);
});

test('feed id is handed over before the story, and a story failure does not lose it', async () => {
  const calls = fakeMeta({ storyFails: true });
  let saved = null;
  const out = await pub.publishDaily(daily, { ...OPTS, onFeedPublished: async (id) => { saved = id; calls.log.push(['saved', id]); } });
  assert.match(saved, /^post-/);
  assert.equal(out.feedPostId, saved);
  assert.equal(out.storyPostId, null);
  assert.match(out.storyError, /Story exploded/);
  const order = calls.log.map(x => x[0]);
  assert.ok(order.indexOf('saved') < order.lastIndexOf('create'), 'saved before the story container was even created');
});

// ───────────── auto-post-ig: what counts as "already posted" ─────────────
const OrigDate = Date;
function pinNow(iso) {
  const fixed = new OrigDate(iso).getTime();
  global.Date = class extends OrigDate { constructor(...a) { super(...(a.length ? a : [fixed])); } static now() { return fixed; } };
}
const unpin = () => { global.Date = OrigDate; };
const cron = { httpMethod: 'POST', body: JSON.stringify({ next_run: 'x' }) };

function mockSite(row, { metaFails = false } = {}) {
  const seen = { patches: [] };
  const meta = fakeMeta({ publishFailures: metaFails ? 99 : 0, failMessage: 'Invalid OAuth access token' });
  const metaFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('graph.facebook.com')) return metaFetch(url, opts);
    if (u.includes('get-daily')) return json({});
    if (u.includes('/rest/v1/daily') && opts.method === 'PATCH') { seen.patches.push(JSON.parse(opts.body)); return json([]); }
    if (u.includes('/rest/v1/daily')) return json([row]);
    throw new Error('unexpected ' + u);
  };
  return { seen, meta };
}
async function runAuto(event) {
  delete require.cache[require.resolve('../netlify/functions/auto-post-ig.js')];
  // Skip image generation and the caption model: not what is under test.
  const gen = require.resolve('../netlify/functions/generate-ig-graphic.js');
  const cap = require.resolve('../netlify/functions/ig-caption.js');
  require.cache[gen] = { id: gen, filename: gen, loaded: true, exports: { generateAndUpload: async () => ({ feedImageUrl: 'f', storyImageUrl: 'st', slide2Url: 's2' }) } };
  require.cache[cap] = { id: cap, filename: cap, loaded: true, exports: { generateCaption: async () => 'cap' } };
  const { handler } = require('../netlify/functions/auto-post-ig.js');
  const res = await handler(event);
  return { status: res.statusCode, body: JSON.parse(res.body || '{}') };
}
const base = { synopsis_approved: 'cool one', feed_image_url: 'x-daily-slide1', story_image_url: null };
const at8 = '2026-12-18T13:01:30Z';

test('Dec 18: flag set with NO post id and no claim time does not block the 8am run — it posts', async () => {
  const { seen } = mockSite({ ...base, ig_posted: true, ig_post_id: null, ig_posted_at: null });
  pinNow(at8);
  try {
    const r = await runAuto(cron);
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    const final = seen.patches.find(p => p.ig_post_id);
    assert.match(final.ig_post_id, /^post-/);
  } finally { unpin(); }
});

test('a day with a post id is still skipped', async () => {
  const { seen } = mockSite({ ...base, ig_posted: true, ig_post_id: '123', ig_posted_at: '2026-12-18T13:01:50Z' });
  pinNow(at8);
  try {
    const r = await runAuto(cron);
    assert.equal(r.body.skipped, true);
    assert.equal(r.body.reason, 'Already posted today');
    assert.equal(seen.patches.length, 0);
  } finally { unpin(); }
});

test('a claim made a minute ago (another run mid-post) is respected', async () => {
  const { seen } = mockSite({ ...base, ig_posted: true, ig_post_id: null, ig_posted_at: '2026-12-18T13:00:40Z' });
  pinNow(at8);
  try {
    const r = await runAuto(cron);
    assert.equal(r.body.reason, 'Post in progress');
    assert.equal(seen.patches.length, 0);
  } finally { unpin(); }
});

test('an abandoned claim (older than 10 minutes) is taken over', async () => {
  mockSite({ ...base, ig_posted: true, ig_post_id: null, ig_posted_at: '2026-12-18T12:30:00Z' });
  pinNow(at8);
  try {
    const r = await runAuto(cron);
    assert.equal(r.body.ok, true);
  } finally { unpin(); }
});

test('when posting fails, the claim is released, the error is saved, and it returns 500 so Netlify retries', async () => {
  const { seen } = mockSite({ ...base, ig_posted: false, ig_post_id: null }, { metaFails: true });
  pinNow(at8);
  try {
    const r = await runAuto(cron);
    assert.equal(r.status, 500);
    const claim = seen.patches[0];
    assert.equal(claim.ig_posted, true);
    assert.ok(claim.ig_posted_at);
    const release = seen.patches.find(p => p.ig_posted === false);
    assert.deepEqual(release, { ig_posted: false, ig_posted_at: null });
    const err = seen.patches.find(p => 'ig_error' in p && p.ig_error);
    assert.match(err.ig_error, /Invalid OAuth/);
  } finally { unpin(); }
});
