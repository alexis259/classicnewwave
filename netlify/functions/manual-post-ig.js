// netlify/functions/manual-post-ig.js
// Manual trigger for posting today's graphic to Instagram from the control room.
// Background function (15-min timeout) but NO schedule — unscheduled background
// functions accept HTTP POST, unlike scheduled ones which Netlify locks to cron-only.

const { generateAndUpload } = require('./generate-ig-graphic');
const { generateCaption } = require('./ig-caption');
const { publishDaily, describeError, recordIgError } = require('./ig-publish');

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

  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, headers, body: JSON.stringify({ error: 'Method not allowed' }) };
  }

  // Password auth — always required, no cron bypass
  let body;
  try {
    body = JSON.parse(event.body || '{}');
  } catch {
    return { statusCode: 400, headers, body: JSON.stringify({ error: 'Bad request' }) };
  }

  if (body.password !== ADMIN_PW) {
    return { statusCode: 401, headers, body: JSON.stringify({ error: 'Unauthorized' }) };
  }

  if (!META_IG_USER_ID || !META_PAGE_ACCESS_TOKEN) {
    return { statusCode: 200, headers, body: JSON.stringify({ skipped: true, reason: 'Meta credentials not configured' }) };
  }

  let dateKey = toNYCDateKey(new Date());
  try {

    // Force-refresh weather score so the graphic uses the latest OWM forecast
    const siteUrl = process.env.URL || process.env.DEPLOY_URL;
    let rainTiming = null;
    if (siteUrl) {
      console.log(`manual-post-ig: force-refreshing score siteUrl=${siteUrl}`);
      const gdRes = await fetch(`${siteUrl}/.netlify/functions/get-daily?force=true`);
      console.log(`manual-post-ig: get-daily?force=true responded ${gdRes.status}`);
      try {
        const gdBody = await gdRes.json();
        rainTiming = gdBody.rain_timing ?? null;
      } catch (e) { /* non-fatal — caption just won't have timing context */ }
    }

    const rows = await supabaseFetch(`/daily?date_key=eq.${encodeURIComponent(dateKey)}&select=*`);
    if (!rows || rows.length === 0) {
      return { statusCode: 404, headers, body: JSON.stringify({ error: 'No weather data for today' }) };
    }
    const row = rows[0];

    // Always regenerate graphics — score may have changed from the force-refresh
    row.story_image_url = null;
    row.feed_image_url = null;

    const nycDay = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'long' }).format(new Date());
    const templateType = nycDay === 'Monday' ? 'weekly' : 'daily';

    console.log(`manual-post-ig: generating graphics (${templateType})`);
    const urls = await generateAndUpload(row, dateKey, templateType);
    row.feed_image_url = urls.feedImageUrl;
    row.story_image_url = urls.storyImageUrl;
    row.slide2_url = urls.slide2Url;

    const feedImageUrl = row.feed_image_url || row.story_image_url;
    const caption = await generateCaption(row, rainTiming);

    const record = (feedPostId) => supabaseFetch(`/daily?date_key=eq.${encodeURIComponent(dateKey)}`, {
      method: 'PATCH',
      headers: { 'Prefer': 'return=minimal' },
      body: JSON.stringify({
        ig_posted: true,
        ig_post_id: feedPostId,
        ig_caption: caption,
        ig_posted_at: new Date().toISOString()
      })
    });

    const { feedPostId, storyPostId, storyError } = await publishDaily({
      templateType, feedImageUrl, slide2Url: row.slide2_url,
      storyImageUrl: row.story_image_url, caption
    }, { onFeedPublished: record });
    await recordIgError(dateKey, storyError ? `story: ${storyError}` : null);

    console.log(`manual-post-ig: posted feed=${feedPostId} story=${storyPostId}${storyError ? ' (story failed: ' + storyError + ')' : ''}`);
    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({ ok: true, feedPostId, storyPostId, caption })
    };

  } catch (err) {
    console.error('manual-post-ig error:', err);
    // A background function returns 202 before it runs, so the control room never sees
    // this response. Save the reason on the row so the card can show it.
    await recordIgError(dateKey, describeError(err));
    return { statusCode: 500, headers, body: JSON.stringify({ error: err.message }) };
  }
};
