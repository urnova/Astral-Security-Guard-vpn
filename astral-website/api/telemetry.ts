// Proxy Vercel vers Astral Hub Services — Télémétrie & Rapports d'erreurs opt-in.
// Variable d'environnement requise sur Vercel : VANGUARD_HUB_TELEMETRY_KEY (ask_tel_*)

const HUB_BASE = 'https://www.astraltechnologie.fr/api/services';

export default async function handler(req: any, res: any) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const key = process.env.VANGUARD_HUB_TELEMETRY_KEY;
  if (!key) {
    return res.status(503).json({ error: 'Telemetry service not configured' });
  }

  const body = req.body || {};
  const kind = body.kind === 'event' ? 'event' : 'error';
  if (kind === 'event' && body.consent?.analytics !== true) {
    return res.status(400).json({ error: 'Explicit analytics consent required' });
  }

  const target = kind === 'event' ? `${HUB_BASE}/telemetry/event` : `${HUB_BASE}/telemetry/error`;
  try {
    const upstream = await fetch(target, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-service-key': key,
      },
      body: JSON.stringify(body),
    });
    const text = await upstream.text();
    res.status(upstream.status);
    res.setHeader('Content-Type', 'application/json');
    return res.send(text);
  } catch (err: any) {
    return res.status(502).json({ error: err?.message || 'Upstream hub error' });
  }
}
