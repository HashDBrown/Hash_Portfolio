export const config = { runtime: 'edge' };

const BOT_PATTERNS = /bot|crawler|spider|crawling|headless|preview|curl|wget|python-requests|axios|node-fetch|monitor|pingdom|uptimerobot|lighthouse|gtmetrix|facebookexternalhit|slackbot|twitterbot|discordbot|telegrambot|whatsapp|linkedinbot|embedly|quora|outbrain|pinterest|ahrefs|semrush|dotbot|mj12bot|petalbot|bytespider/i;

const ALLOWED_ORIGINS = [
  'https://www.hash-dev.us',
  'https://hash-dev.us',
];

const MAX_BODY_BYTES = 2048;

// Best-effort rate limit. Vercel reuses a warm edge isolate for many requests, so this
// stops one client hammering the endpoint, but the counts aren't shared across regions or
// cold starts. A hard global limit would need a shared store such as Upstash Redis.
const RATE_LIMIT = 20; // events per IP per window
const RATE_WINDOW_MS = 60_000;
const hits = new Map<string, { count: number; reset: number }>();

function rateLimited(ip: string): boolean {
  const now = Date.now();
  const entry = hits.get(ip);
  if (!entry || now > entry.reset) {
    if (hits.size > 5000) {
      for (const [key, value] of hits) if (now > value.reset) hits.delete(key);
    }
    hits.set(ip, { count: 1, reset: now + RATE_WINDOW_MS });
    return false;
  }
  entry.count += 1;
  return entry.count > RATE_LIMIT;
}

function corsHeaders(origin: string) {
  const allow = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

// Client-supplied text shown as normal Discord text: strip control characters, collapse
// whitespace, cap the length, then escape markdown so nobody can inject links or formatting.
function text(value: unknown, max: number, fallback = ''): string {
  if (typeof value !== 'string') return fallback;
  // eslint-disable-next-line no-control-regex -- stripping control characters is the point
  const s = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return fallback;
  return truncate(s, max).replace(/([\\*_~|`>[\]])/g, '\\$1');
}

// Text shown inside a `code span`: markdown isn't parsed there, only backticks matter.
function code(value: unknown, max: number, fallback = ''): string {
  if (typeof value !== 'string') return fallback;
  // eslint-disable-next-line no-control-regex -- stripping control characters is the point
  const s = value.replace(/[\u0000-\u001f\u007f`]/g, ' ').replace(/\s+/g, ' ').trim();
  return s ? truncate(s, max) : fallback;
}

export default async function handler(request: Request) {
  const origin = request.headers.get('origin') || '';
  const headers = corsHeaders(origin);

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers });
  }
  if (request.method !== 'POST') {
    return new Response('method not allowed', { status: 405, headers });
  }

  // Browsers always send Origin on a POST, so a missing or foreign one is a script, not a visitor.
  if (!ALLOWED_ORIGINS.includes(origin)) {
    return new Response('forbidden', { status: 403, headers });
  }

  const ua = request.headers.get('user-agent') || '';
  if (BOT_PATTERNS.test(ua)) {
    return new Response(null, { status: 204, headers });
  }

  // Vercel-provided geo + IP headers (set at Vercel's edge, not by the client)
  const ip =
    request.headers.get('x-forwarded-for')?.split(',')[0].trim() ||
    request.headers.get('x-real-ip') ||
    'unknown';

  if (rateLimited(ip)) {
    return new Response('too many requests', { status: 429, headers });
  }

  const raw = await request.text().catch(() => '');
  if (raw.length > MAX_BODY_BYTES) {
    return new Response('payload too large', { status: 413, headers });
  }
  let body: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') body = parsed;
  } catch {
    return new Response('bad request', { status: 400, headers });
  }

  const country = text(request.headers.get('x-vercel-ip-country'), 8, '??');
  const region = text(request.headers.get('x-vercel-ip-country-region'), 16);
  let cityHeader = request.headers.get('x-vercel-ip-city') || '';
  try {
    cityHeader = decodeURIComponent(cityHeader);
  } catch {
    /* keep the raw value */
  }
  const city = text(cityHeader, 60, '??');
  const location = `${city}, ${region} ${country}`.replace(/\s+/g, ' ').trim();

  const session = typeof body.session === 'string'
    ? body.session.replace(/[^a-z0-9]/gi, '').slice(0, 12)
    : '';
  const utmRaw = body.utm && typeof body.utm === 'object' ? (body.utm as Record<string, unknown>) : {};
  const utm = {
    source: text(utmRaw.source, 40),
    medium: text(utmRaw.medium, 40),
    campaign: text(utmRaw.campaign, 60),
  };
  const campaignField = utm.source
    ? {
        name: '🎯 Campaign',
        value: `**${utm.source}** / ${utm.medium || '?'}${utm.campaign ? ` / ${utm.campaign}` : ''}`,
        inline: false,
      }
    : null;

  const fields: { name: string; value: string; inline: boolean }[] = [];
  let embed: Record<string, unknown>;

  if (body.type === 'click') {
    const label = text(body.label, 80, 'Unknown click');
    if (campaignField) fields.push(campaignField);
    fields.push({ name: '📍 Location', value: location, inline: true });
    embed = {
      title: `🖱️ ${label}`,
      color: 0x3b82f6,
      fields,
    };
  } else {
    const path = code(body.path, 100, '/');
    const ref = text(body.referrer, 100, 'direct');
    const screen = text(body.screen, 20, 'unknown');
    const lang = text(body.language, 20, 'unknown');

    if (campaignField) fields.push(campaignField);
    fields.push(
      { name: '📍 Location', value: location, inline: true },
      { name: '🌐 IP', value: `\`${code(ip, 64, 'unknown')}\``, inline: true },
      { name: '🔗 Referrer', value: ref === 'direct' ? '*direct*' : ref, inline: true },
      { name: '🖥️ Screen / Lang', value: `${screen} · ${lang}`, inline: true },
    );
    // Single-page site: only worth showing when they landed on a specific #section.
    if (path !== '/') fields.push({ name: '📄 Landed on', value: `\`${path}\``, inline: true });
    fields.push({ name: '🤖 User Agent', value: `\`\`\`${code(ua, 400, 'unknown')}\`\`\``, inline: false });

    embed = {
      title: '👀 New portfolio visit',
      color: utm.source ? 0xf59e0b : 0x10b981,
      fields,
    };
  }

  embed.timestamp = new Date().toISOString();
  if (session) embed.footer = { text: `Visitor ${session}` };

  const webhook = process.env.DISCORD_WEBHOOK;
  if (webhook) {
    try {
      const res = await fetch(webhook, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ embeds: [embed], allowed_mentions: { parse: [] } }),
      });
      if (!res.ok) {
        // Shows up in Vercel's function logs instead of the visit silently disappearing.
        console.error('Discord webhook rejected ping', res.status, await res.text().catch(() => ''));
      }
    } catch (err) {
      console.error('Discord webhook request failed', err);
    }
  }

  return new Response(null, { status: 204, headers });
}
