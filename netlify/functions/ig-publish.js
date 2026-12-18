// netlify/functions/ig-publish.js
// The one place that talks to Instagram's publishing API. auto-post-ig (8am cron)
// and manual-post-ig (control room Re-post) both use it, so they can't drift.
//
// Why retries: Meta sometimes answers media_publish with "Media ID is not available"
// (or "cannot be found") even though the container reported FINISHED. It is
// transient; Meta's own guidance is to wait and retry, then rebuild the container.
// Before this, one such answer killed the whole post and nothing tried again.

const META_API = 'https://graph.facebook.com/v21.0';

const creds = () => ({
  userId: process.env.META_IG_USER_ID,
  token: process.env.META_PAGE_ACCESS_TOKEN
});

// An error from Meta, with the step it happened at and everything needed to look
// it up (code, subcode, trace id). The token is never part of it.
class MetaError extends Error {
  constructor(step, e = {}) {
    super(`Meta ${step} error: ${e.message || 'unknown error'}`);
    this.name = 'MetaError';
    this.step = step;
    this.code = e.code ?? null;
    this.subcode = e.error_subcode ?? null;
    this.fbtrace = e.fbtrace_id ?? null;
  }
  // "Media ID is not available" / "media cannot be found": worth waiting and retrying.
  get transient() {
    return /not available|cannot be found|not found|not ready/i.test(this.message)
      || [2207006, 2207027, 2207008].includes(this.subcode);
  }
  describe() {
    const bits = [this.message];
    if (this.code != null) bits.push(`code ${this.code}`);
    if (this.subcode != null) bits.push(`subcode ${this.subcode}`);
    if (this.fbtrace) bits.push(`trace ${this.fbtrace}`);
    return bits.join(' · ');
  }
}

const realSleep = (ms) => new Promise(r => setTimeout(r, ms));

async function metaPost(path, params, step) {
  const { userId, token } = creds();
  const body = new URLSearchParams({ access_token: token, ...params });
  const res = await fetch(`${META_API}/${userId}/${path}`, { method: 'POST', body });
  const data = await res.json();
  if (data.error) throw new MetaError(step, data.error);
  return data.id;
}

const createCarouselItem = (imageUrl) =>
  metaPost('media', { image_url: imageUrl, is_carousel_item: 'true' }, 'carousel item');

const createCarouselContainer = (childIds, caption) =>
  metaPost('media', { media_type: 'CAROUSEL', caption, children: childIds.join(',') }, 'carousel container');

const createImageContainer = (imageUrl, caption) =>
  metaPost('media', { image_url: imageUrl, caption }, 'image container');

const createStoryContainer = (imageUrl) =>
  metaPost('media', { image_url: imageUrl, media_type: 'STORIES' }, 'story container');

async function waitForContainer(containerId, { maxWaitMs = 90000, intervalMs = 3000, sleep = realSleep } = {}) {
  const { token } = creds();
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    const res = await fetch(`${META_API}/${containerId}?fields=status_code&access_token=${token}`);
    const data = await res.json();
    if (data.status_code === 'FINISHED') return;
    if (data.status_code === 'ERROR') throw new MetaError('container processing', { message: `container ${containerId} failed to process` });
    await sleep(intervalMs);
  }
  throw new MetaError('container processing', { message: `container ${containerId} timed out after ${maxWaitMs}ms` });
}

// Publish, waiting and retrying while Meta says the media isn't available yet.
async function publishContainer(containerId, { delays = [3000, 8000, 15000, 30000], sleep = realSleep } = {}) {
  let attempt = 0;
  for (;;) {
    try {
      return await metaPost('media_publish', { creation_id: containerId }, 'publish');
    } catch (e) {
      if (!(e instanceof MetaError) || !e.transient || attempt >= delays.length) throw e;
      console.warn(`ig-publish: publish said "${e.message}" — waiting ${delays[attempt]}ms then retrying (${attempt + 1}/${delays.length})`);
      await sleep(delays[attempt++]);
    }
  }
}

// Build the containers and publish the feed post. If publishing still fails after
// the waits, Meta's advice is a fresh container, so rebuild once and go again.
async function publishFeed({ templateType, feedImageUrl, slide2Url, caption }, opts = {}) {
  const attemptOnce = async () => {
    let containerId;
    if (templateType === 'daily' && slide2Url) {
      const [a, b] = await Promise.all([createCarouselItem(feedImageUrl), createCarouselItem(slide2Url)]);
      await Promise.all([waitForContainer(a, opts), waitForContainer(b, opts)]);
      containerId = await createCarouselContainer([a, b], caption);
    } else {
      containerId = await createImageContainer(feedImageUrl, caption);
    }
    await waitForContainer(containerId, opts);
    // Meta sometimes needs a beat between FINISHED and being publishable.
    await (opts.sleep || realSleep)(opts.settleMs ?? 2000);
    return publishContainer(containerId, opts);
  };

  try {
    return await attemptOnce();
  } catch (e) {
    if (!(e instanceof MetaError) || !e.transient) throw e;
    console.warn(`ig-publish: feed publish failed after retries (${e.message}) — rebuilding the containers once`);
    return attemptOnce();
  }
}

async function publishStory(storyImageUrl, opts = {}) {
  const id = await createStoryContainer(storyImageUrl);
  await waitForContainer(id, opts);
  await (opts.sleep || realSleep)(opts.settleMs ?? 2000);
  return publishContainer(id, opts);
}

// Feed first, recorded the moment it is live (onFeedPublished), THEN the story.
// A story failure must never lose the feed post's id — without it a repost would
// publish the day twice.
async function publishDaily(args, { onFeedPublished, ...opts } = {}) {
  const feedPostId = await publishFeed(args, opts);
  if (onFeedPublished) await onFeedPublished(feedPostId);
  let storyPostId = null;
  let storyError = null;
  try {
    storyPostId = await publishStory(args.storyImageUrl, opts);
  } catch (e) {
    storyError = e instanceof MetaError ? e.describe() : e.message;
    console.error('ig-publish: feed is live but the story failed:', storyError);
  }
  return { feedPostId, storyPostId, storyError };
}

// The control room card shows `ig_error` in red. It is a separate write on purpose:
// if the column hasn't been added yet (see docs), only this write fails, never the post.
async function recordIgError(dateKey, message) {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_KEY;
  if (!url || !key) return;
  try {
    const res = await fetch(`${url}/rest/v1/daily?date_key=eq.${encodeURIComponent(dateKey)}`, {
      method: 'PATCH',
      headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify({ ig_error: message ? String(message).slice(0, 500) : null })
    });
    if (!res.ok && message) console.warn('ig-publish: could not save ig_error (add the column? see docs):', res.status);
  } catch (e) {
    console.warn('ig-publish: could not save ig_error:', e.message);
  }
}

// Plain-language line for the control room card.
function describeError(e) {
  if (e instanceof MetaError) return `${e.step}: ${e.describe()}`;
  return e && e.message ? e.message : String(e);
}

module.exports = {
  MetaError, publishDaily, publishFeed, publishStory, publishContainer,
  waitForContainer, describeError, recordIgError, META_API
};
