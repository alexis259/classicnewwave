// netlify/functions/auto-post-ig.js
// Posts today's story graphic to Instagram (feed + story) via Meta Graph API
// Triggered by Netlify scheduled cron at 8:00 AM New York time (see schedule-gate.js), or manually from admin panel

const { generateAndUpload } = require('./generate-ig-graphic');
const { generateCaption } = require('./ig-caption');
const { publishDaily, describeError, recordIgError } = require('./ig-publish');
const { shouldSkipCron } = require('./schedule-gate');

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY;
const META_IG_USER_ID = process.env.META_IG_USER_ID;
const META_PAGE_ACCESS_TOKEN = process.env.META_PAGE_ACCESS_TOKEN;
const ADMIN_PW = process.env.ADMIN_PW;

async function supabaseFetch(path, options = {}) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1${path}`, {
    ...options,
    headers: {
      'apikey': SUPABASE_KEY,
      'Authorization': `Bearer ${SUPABASE_KEY}`,
      'Content-Type': 'application/json',
      'Prefer': 'return=representation',
      ...options.headers
    }
  });
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

function toNYCDateKey(date) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(date);
}

exports.handler = async (event) => {
  const headers = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Type': 'application/json'
  };

  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers, body: '' };
  }

  // Manual POST from admin — verify password (skip check for Netlify scheduled cron events)
  let isCron = false;
  if (event.httpMethod === 'POST') {
    try {
      const body = JSON.parse(event.body || '{}');
      isCron = !!body.next_run; // Netlify cron events include next_run timestamp
      if (!isCron && body.password !== ADMIN_PW) {
        return { statusCode: 401, headers, body: JSON.stringify({ error: 'Unauthorized' }) };
      }
    } catch {
      return { statusCode: 400, headers, body: JSON.stringify({ error: 'Bad request' }) };
    }
  }

  // Cron is scheduled at both UTC hours that could be 8am New York; only the one
  // that is actually 8am proceeds, so this stays correct across daylight saving.
  if (shouldSkipCron(event, 8, 'auto-post-ig')) {
    return { statusCode: 200, headers, body: JSON.stringify({ skipped: true, reason: 'Not 8am New York time' }) };
  }

  // Guard: skip without Meta credentials — safe to deploy before creds are ready
  if (!META_IG_USER_ID || !META_PAGE_ACCESS_TOKEN) {
    console.log('auto-post-ig: Meta credentials not configured — skipping');
    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({ skipped: true, reason: 'Meta credentials not configured' })
    };
  }

  let claimed = false;   // we set the in-flight claim and haven't produced a post yet
  let feedLive = false;  // the feed post is on Instagram
  let dateKey = toNYCDateKey(new Date());
  try {

    // Always force-refresh before posting so the score reflects the latest OWM forecast.
    // Handles row creation, synopsis generation, and re-scoring in one call —
    // avoids stale scores from early-morning row creation when the forecast was different.
    const siteUrl = process.env.URL || process.env.DEPLOY_URL;
    let rainTiming = null;
    if (siteUrl) {
      console.log(`auto-post-ig: force-refreshing weather score before posting siteUrl=${siteUrl}`);
      const gdRes = await fetch(`${siteUrl}/.netlify/functions/get-daily?force=true`);
      console.log(`auto-post-ig: get-daily?force=true responded ${gdRes.status}`);
      try {
        const gdBody = await gdRes.json();
        rainTiming = gdBody.rain_timing ?? null;
      } catch (e) { /* non-fatal — caption just won't have timing context */ }
    } else {
      console.error('auto-post-ig: URL env var not set — cannot force-refresh score');
    }

    const rows = await supabaseFetch(`/daily?date_key=eq.${encodeURIComponent(dateKey)}&select=*`);
    console.log(`auto-post-ig: fetched ${rows?.length ?? 0} row(s) for ${dateKey}`);

    if (!rows || rows.length === 0) {
      return { statusCode: 404, headers, body: JSON.stringify({ error: 'No weather data for today' }) };
    }
    const row = rows[0];

    // Clear cached images — score may have changed, so always regenerate the graphic
    row.story_image_url = null;
    row.feed_image_url = null;

    // Determine template type: weekly on Mondays, daily otherwise
    const nycDay = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'long' }).format(new Date());
    const templateType = nycDay === 'Monday' ? 'weekly' : 'daily';

    // A post with no synopsis is worse than a late one. The force-refresh above
    // generates it (from 8am New York on); if that didn't produce one, fail BEFORE
    // claiming the post so Netlify's own retry (1 min, then 2 min) can try again.
    if (isCron && !row.ig_posted && !String(row.synopsis_approved || '').trim()) {
      console.error('auto-post-ig: no synopsis after refresh — not posting; failing so Netlify retries');
      return { statusCode: 500, headers, body: JSON.stringify({ error: 'No synopsis available yet' }) };
    }

    // "Posted" means Instagram gave us a post id, not just that a flag is set. A flag
    // with no id is either a claim still in flight (recent) or a stray / abandoned
    // one, which must not silence the 8am job (it did on Dec 18: the flag was already
    // true with no post at all, and the run skipped without trying).
    const CLAIM_WINDOW_MS = 10 * 60 * 1000;
    if (isCron && row.ig_posted && row.ig_post_id) {
      console.log('auto-post-ig: already posted today — skipping (cron)');
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({ skipped: true, reason: 'Already posted today' })
      };
    }
    if (isCron && row.ig_posted && !row.ig_post_id) {
      const claimedAt = row.ig_posted_at ? new Date(row.ig_posted_at).getTime() : 0;
      if (claimedAt && Date.now() - claimedAt < CLAIM_WINDOW_MS) {
        console.log('auto-post-ig: another run is posting right now — skipping (cron)');
        return { statusCode: 200, headers, body: JSON.stringify({ skipped: true, reason: 'Post in progress' }) };
      }
      console.warn('auto-post-ig: ig_posted is set but there is no post id — treating the day as NOT posted');
    }

    // Claim the post so a concurrent duplicate run skips; the claim carries its time
    // so a crashed run's claim goes stale instead of blocking forever.
    if (isCron) {
      await supabaseFetch(`/daily?date_key=eq.${encodeURIComponent(dateKey)}`, {
        method: 'PATCH',
        headers: { 'Prefer': 'return=minimal' },
        body: JSON.stringify({ ig_posted: true, ig_posted_at: new Date().toISOString() })
      });
    }

    // Generate images if not yet created, or if they predate the carousel format
    const hasCarouselImages = row.feed_image_url?.includes('-daily-slide1');
    if (!row.story_image_url || (templateType === 'daily' && !hasCarouselImages)) {
      console.log(`auto-post-ig: generating graphics (${templateType})`);
      const urls = await generateAndUpload(row, dateKey, templateType);
      row.feed_image_url = urls.feedImageUrl;
      row.story_image_url = urls.storyImageUrl;
      row.slide2_url = urls.slide2Url;
    } else if (templateType === 'daily') {
      // Carousel images already generated — derive slide2 URL from naming convention
      row.slide2_url = `${SUPABASE_URL}/storage/v1/object/public/story-images/${dateKey}-daily-slide2.png`;
      console.log('auto-post-ig: using existing carousel images');
    }

    const feedImageUrl = row.feed_image_url || row.story_image_url;
    const caption = await generateCaption(row, rainTiming);

    const record = (feedPostId) => { feedLive = true; return supabaseFetch(`/daily?date_key=eq.${encodeURIComponent(dateKey)}`, {
      method: 'PATCH',
      headers: { 'Prefer': 'return=minimal' },
      body: JSON.stringify({
        ig_posted: true,
        ig_post_id: feedPostId,
        ig_caption: caption,
        ig_posted_at: new Date().toISOString()
      })
    }); };

    claimed = isCron;
    const { feedPostId, storyPostId, storyError } = await publishDaily({
      templateType, feedImageUrl, slide2Url: row.slide2_url,
      storyImageUrl: row.story_image_url, caption
    }, { onFeedPublished: record });
    claimed = false;
    await recordIgError(dateKey, storyError ? `story: ${storyError}` : null);

    console.log(`auto-post-ig: posted feed=${feedPostId} story=${storyPostId}${storyError ? ' (story failed: ' + storyError + ')' : ''}`);
    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({ ok: true, feedPostId, storyPostId, caption })
    };

  } catch (err) {
    console.error('auto-post-ig error:', err);
    // Give the claim back so Netlify's retry (1 min, then 2 min) can actually try again.
    // Never when the feed is already live: releasing then would invite a double post.
    if (claimed && !feedLive) {
      try {
        await supabaseFetch(`/daily?date_key=eq.${encodeURIComponent(dateKey)}`, {
          method: 'PATCH',
          headers: { 'Prefer': 'return=minimal' },
          body: JSON.stringify({ ig_posted: false, ig_posted_at: null })
        });
      } catch (e) { console.error('auto-post-ig: could not release the claim:', e.message); }
    }
    await recordIgError(dateKey, describeError(err));
    return { statusCode: 500, headers, body: JSON.stringify({ error: err.message }) };
  }
};
