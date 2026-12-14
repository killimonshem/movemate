const fetch = require('node-fetch');

const rateWindowMs = 60_000;
const requestsByIp = new Map();
const vehicleCache = new Map();
let nextCleanup = 0;

function setHeaders(req, res) {
  const { PARKING_ALLOWED_ORIGINS: origins, PARKING_APP_URL: app } = process.env;
  if (!origins && !app) {
    res.setHeader('Access-Control-Allow-Origin', '*');
  } else {
    res.setHeader('Vary', 'Origin');
    const origin = req.headers?.origin;
    for (const entry of [...(origins || '').split(','), app]) {
      if (!URL.canParse(entry)) continue;
      const url = new URL(entry);
      if (['http:', 'https:'].includes(url.protocol) && origin === url.origin) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        break;
      }
    }
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
}

function secondsToRetry(req) {
  const now = Date.now();
  const cutoff = now - rateWindowMs;
  if (now >= nextCleanup) {
    for (const [ip, requests] of requestsByIp) {
      if (requests[requests.length - 1] <= cutoff) requestsByIp.delete(ip);
    }
    nextCleanup = now + rateWindowMs;
  }
  const forwarded = req.headers?.['x-forwarded-for'];
  const ip = String(forwarded || '').split(',')[0].trim() || req.headers?.['x-real-ip'] || req.socket?.remoteAddress || 'unknown';
  const requests = (requestsByIp.get(ip) || []).filter(time => time > cutoff);
  if (requests.length >= 30) return Math.ceil((requests[0] - cutoff) / 1000);
  requests.push(now);
  requestsByIp.set(ip, requests);
  return 0;
}

async function handler(req, res) {
  setHeaders(req, res);

  // Handle preflight requests
  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  // Only allow POST requests
  if (req.method !== 'POST') {
    return res.status(405).json({ message: 'Method not allowed' });
  }

  const retryAfter = secondsToRetry(req);
  if (retryAfter) {
    res.setHeader('Retry-After', String(retryAfter));
    return res.status(429).json({ error: 'Too many requests' });
  }

  let timer;
  try {
    let body = req.body;
    if (typeof body === 'string') {
      try {
        body = body.trim() ? JSON.parse(body) : {};
      } catch (_parseErr) {
        return res.status(400).json({ message: 'Invalid JSON request body' });
      }
    }

    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ message: 'Request body must be a JSON object' });
    }

    const rawRegistration = body.registrationNumber;
    const registrationNumber =
      typeof rawRegistration === 'string'
        ? rawRegistration.trim().replace(/\s+/g, '').toUpperCase()
        : '';

    if (!registrationNumber) {
      return res.status(400).json({ message: 'Registration number is required' });
    }

    if (!/^[A-Z0-9]{1,8}$/.test(registrationNumber)) {
      return res.status(400).json({ message: 'Invalid registration number format' });
    }

    if (!process.env.DVLA_API_KEY) {
      console.error('DVLA_API_KEY environment variable is not configured');
      return res.status(500).json({ error: 'DVLA service is not configured' });
    }

    const cached = vehicleCache.get(registrationNumber);
    if (cached && cached.expires > Date.now()) return res.status(cached.status).json(cached.data);
    vehicleCache.delete(registrationNumber);

    const controller = new AbortController();
    timer = setTimeout(() => controller.abort(), 10_000);
    const response = await fetch('https://driver-vehicle-licensing.api.gov.uk/vehicle-enquiry/v1/vehicles', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.DVLA_API_KEY,
        'User-Agent': 'node-fetch'
      },
      body: JSON.stringify({ registrationNumber }),
      signal: controller.signal,
    });

    const rawText = await response.text();
    let data = null;

    if (rawText) {
      try {
        data = JSON.parse(rawText);
      } catch (_jsonErr) {
        if (response.ok) {
          return res.status(502).json({ error: 'Invalid response from DVLA service' });
        }
        data = { message: rawText };
      }
    } else {
      data = response.ok ? {} : { message: 'Empty response from DVLA service' };
    }

    if (response.status === 200 || response.status === 404) {
      if (!vehicleCache.has(registrationNumber) && vehicleCache.size >= 500) {
        vehicleCache.delete(vehicleCache.keys().next().value);
      }
      const ttl = response.status === 200 ? 600_000 : 60_000;
      vehicleCache.set(registrationNumber, { status: response.status, data, expires: Date.now() + ttl });
    }
    return res.status(response.status).json(data);
  } catch (err) {
    if (err?.name === 'AbortError') return res.status(504).json({ error: 'DVLA service timed out' });
    console.error('DVLA request failed');
    return res.status(500).json({ error: 'Failed to contact DVLA service' });
  } finally {
    clearTimeout(timer);
  }
}

handler.resetStateForTest = () => {
  vehicleCache.clear();
  requestsByIp.clear();
  nextCleanup = 0;
};

module.exports = handler;
