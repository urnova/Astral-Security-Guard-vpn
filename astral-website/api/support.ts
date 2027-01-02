// Proxy Vercel vers Astral Hub Services — Support hybride (Eva + Tickets humains).
// Variable d'environnement requise sur Vercel : VANGUARD_HUB_SUPPORT_KEY (ask_sup_*)

const HUB_BASE = 'https://www.astraltechnologie.fr/api/services';

export default async function handler(req: any, res: any) {
  const key = process.env.VANGUARD_HUB_SUPPORT_KEY;
  if (!key) {
    return res.status(503).json({ error: 'Support service not configured' });
  }

  const action = String(req.query?.action || req.body?.action || 'chat');
  const routeMap: Record<string, string> = {
    config: '/config',
    chat: '/support/chat',
    ticket: '/support/ticket',
    reply: '/support/ticket/reply',
    sync: '/support/tickets/sync',
  };
  const suffix = routeMap[action];
  if (!suffix) {
    return res.status(400).json({ error: 'Unsupported support action' });
  }

  try {
    const url =
      req.method === 'GET' && action === 'config'
        ? `${HUB_BASE}/config`
        : req.method === 'GET' && action === 'ticket'
          ? `${HUB_BASE}/support/ticket?id=${encodeURIComponent(String(req.query?.id || ''))}&token=${encodeURIComponent(String(req.query?.token || ''))}`
          : `${HUB_BASE}${suffix}`;

    const upstream = await fetch(url, {
      method: req.method === 'GET' ? 'GET' : 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-service-key': key,
      },
      body: req.method === 'GET' ? undefined : JSON.stringify(req.body || {}),
    });
    const text = await upstream.text();
    res.status(upstream.status);
    res.setHeader('Content-Type', 'application/json');
    return res.send(text);
  } catch (err: any) {
    return res.status(502).json({ error: err?.message || 'Upstream hub error' });
  }
}
