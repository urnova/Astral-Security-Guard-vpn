import { useState, useEffect, useRef } from 'react';
import {
  LifeBuoy, Send, Bug, ExternalLink, CheckCircle2, AlertTriangle,
  Sparkles, MessageSquare, RotateCcw, RefreshCw, Inbox, Clock, Plus
} from 'lucide-react';

const api = (window as any).vanguard;

type SupportView = 'eva' | 'ticket' | 'history';

interface ChatMsg {
  role: 'user' | 'assistant';
  content: string;
  truncated?: boolean;
}

interface SavedTicket {
  ticketId: string;
  trackingToken: string;
  subject: string;
  category: 'bug' | 'assistance' | 'suggestion';
  createdAt: number;
  updatedAt?: string;
  status?: string;
  priority?: string;
  messageCount?: number;
  lastMessage?: string;
  lastAuthorRole?: string;
  lastIsTeam?: boolean;
}

interface TicketMessage {
  id?: string;
  authorRole?: 'user' | 'team' | 'agent' | 'eva' | string;
  authorName?: string;
  text?: string;
  isTeam?: boolean;
  createdAt?: string | number;
  // Legacy fallback fields
  author?: string;
  from?: string;
  role?: string;
  message?: string;
  content?: string;
}

interface SyncTicketSummary {
  id: string;
  subject?: string;
  status?: string;
  priority?: string;
  updatedAt?: string;
  messageCount?: number;
  lastMessage?: string;
  lastAuthorRole?: string;
  lastIsTeam?: boolean;
}

const STORAGE_KEY = 'vanguard_support_tickets';
const EVA_LOGO_URL = 'https://eva.astraltechnologie.fr/assets/images/eva-logo.png';

const SUGGESTIONS = [
  'Mon coffre-fort ne s’ouvre pas',
  'Comment configurer le VPN OpenVPN ?',
  'Le compteur FPS reste sur « — »',
  'Comment fonctionnent les mises à jour auto ?',
];

function loadSavedTickets(): SavedTicket[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveTickets(list: SavedTicket[]) {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(list.slice(0, 30)));
  } catch {}
}

export default function SupportTab() {
  const [view, setView] = useState<SupportView>('eva');

  // Eva Chat
  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [input, setInput] = useState('');
  const [sendingChat, setSendingChat] = useState(false);
  const [suggestHuman, setSuggestHuman] = useState(false);
  const [evaLogoBroken, setEvaLogoBroken] = useState(false);
  const endRef = useRef<HTMLDivElement | null>(null);

  // Ticket Form
  const [category, setCategory] = useState<'bug' | 'assistance' | 'suggestion'>('bug');
  const [subject, setSubject] = useState('');
  const [email, setEmail] = useState('');
  const [description, setDescription] = useState('');
  const [includeDiag, setIncludeDiag] = useState(true);
  const [sendingTicket, setSendingTicket] = useState(false);
  const [ticketResult, setTicketResult] = useState<{ ok: boolean; text: string } | null>(null);

  // User profile display name (sent as userName/authorName instead of "Utilisateur")
  const [userDisplayName, setUserDisplayName] = useState('');

  // Tracked Tickets
  const [tickets, setTickets] = useState<SavedTicket[]>(loadSavedTickets);
  const [syncingTickets, setSyncingTickets] = useState(false);
  const [selectedTicket, setSelectedTicket] = useState<SavedTicket | null>(null);
  const [ticketDetail, setTicketDetail] = useState<{ status?: string; messages: TicketMessage[]; loading: boolean; error?: string }>({
    messages: [],
    loading: false,
  });
  const [replyText, setReplyText] = useState('');
  const [sendingReply, setSendingReply] = useState(false);
  const didInitialSyncRef = useRef(false);

  const syncAllTickets = async (listOverride?: SavedTicket[]) => {
    const baseList = listOverride ?? tickets;
    if (!api?.supportSyncTickets || baseList.length === 0) return;
    setSyncingTickets(true);
    try {
      const refs = baseList.slice(0, 30).map((t) => ({ id: t.ticketId, token: t.trackingToken }));
      const res = await api.supportSyncTickets({ tickets: refs });
      const summaries: SyncTicketSummary[] = Array.isArray(res?.tickets) ? res.tickets : [];
      if (summaries.length === 0) return;
      const byId = new Map(summaries.map((s) => [s.id, s]));
      setTickets((prev) => {
        const updated = prev.map((t) => {
          const s = byId.get(t.ticketId);
          if (!s) return t;
          return {
            ...t,
            subject: s.subject || t.subject,
            status: s.status || t.status,
            priority: s.priority || t.priority,
            updatedAt: s.updatedAt || t.updatedAt,
            messageCount: typeof s.messageCount === 'number' ? s.messageCount : t.messageCount,
            lastMessage: typeof s.lastMessage === 'string' ? s.lastMessage : t.lastMessage,
            lastAuthorRole: s.lastAuthorRole || t.lastAuthorRole,
            lastIsTeam: typeof s.lastIsTeam === 'boolean' ? s.lastIsTeam : t.lastIsTeam,
          };
        });
        saveTickets(updated);
        return updated;
      });
      setSelectedTicket((cur) => {
        if (!cur) return cur;
        const s = byId.get(cur.ticketId);
        if (!s || !s.status || s.status === cur.status) return cur;
        return { ...cur, status: s.status, updatedAt: s.updatedAt || cur.updatedAt };
      });
    } catch {
      // Silencieux : garde l'état local affiché
    } finally {
      setSyncingTickets(false);
    }
  };

  useEffect(() => {
    api?.getProfile?.().then((p: any) => {
      if (!p) return;
      const full = [p.firstName, p.lastName].filter(Boolean).join(' ').trim();
      const candidate = full || String(p.displayName || p.username || '').trim();
      if (candidate && candidate.toLowerCase() !== 'utilisateur') {
        setUserDisplayName(candidate);
      }
    }).catch(() => {});
  }, []);

  useEffect(() => {
    if (!didInitialSyncRef.current && tickets.length > 0) {
      didInitialSyncRef.current = true;
      void syncAllTickets(tickets);
    }
  }, [tickets.length]);

  useEffect(() => {
    if (view === 'history' && tickets.length > 0) {
      void syncAllTickets();
    }
  }, [view]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, sendingChat]);

  const toEvaHistory = (items: ChatMsg[]) =>
    items.map((m) => ({
      role: m.role === 'user' ? 'user' : 'eva',
      text: m.content,
    }));

  const sendToEva = async (textRaw: string) => {
    const msg = textRaw.trim();
    if (!msg || sendingChat) return;
    setInput('');
    const nextHist: ChatMsg[] = [...messages, { role: 'user', content: msg }];
    setMessages(nextHist);
    setSendingChat(true);
    try {
      const res = await api?.supportChat?.({ message: msg, history: toEvaHistory(messages) });
      const reply = res?.reply || res?.message || res?.answer || res?.error || 'Eva est temporairement indisponible.';
      if (res?.suggestHuman) setSuggestHuman(true);
      setMessages((prev) => [
        ...prev,
        { role: 'assistant', content: String(reply), truncated: Boolean(res?.truncated) },
      ]);
    } catch (e: any) {
      setMessages((prev) => [...prev, { role: 'assistant', content: e?.message || 'Impossible de joindre le service Support Eva.' }]);
    } finally {
      setSendingChat(false);
    }
  };

  const handleEscalateFromEva = () => {
    const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.content || '';
    setCategory('assistance');
    setSubject(lastUser.slice(0, 72) || 'Demande escaladée depuis Eva');
    setDescription(
      messages
        .map((m) => `${m.role === 'user' ? 'Utilisateur' : 'Eva'} : ${m.content}`)
        .join('\n\n')
    );
    setTicketResult(null);
    setView('ticket');
  };

  const handleSubmitTicket = async () => {
    if (!subject.trim() || !description.trim() || sendingTicket) return;
    setSendingTicket(true);
    setTicketResult(null);
    try {
      const res = await api?.reportIssue?.({
        title: subject.trim(),
        subject: subject.trim(),
        category,
        userName: userDisplayName || undefined,
        email: email.trim() || undefined,
        userEmail: email.trim() || undefined,
        message: description.trim(),
        includeDiagnostics: includeDiag,
        sendAsTelemetryError: category === 'bug',
        evaTranscript: messages.length > 0 ? toEvaHistory(messages) : undefined,
      });
      if (res?.ok || res?.success || res?.ticketId || res?.id) {
        const ticketId = String(res?.ticketId || res?.id || '');
        const trackingToken = String(res?.trackingToken || res?.token || '');
        if (ticketId && trackingToken) {
          const entry: SavedTicket = {
            ticketId,
            trackingToken,
            subject: subject.trim(),
            category,
            createdAt: Date.now(),
            status: res?.status || 'open',
            messageCount: 1,
            lastMessage: description.trim(),
            lastAuthorRole: 'user',
            lastIsTeam: false,
          };
          const updated = [entry, ...tickets.filter((t) => t.ticketId !== ticketId)];
          setTickets(updated);
          saveTickets(updated);
          setSelectedTicket(entry);
        }
        setTicketResult({
          ok: true,
          text: ticketId
            ? `Ticket #${ticketId} enregistré. Vous pouvez suivre les réponses dans « Mes tickets ».`
            : 'Signalement transmis à l’équipe Astral. Merci pour votre retour !',
        });
        setSubject('');
        setDescription('');
        setSuggestHuman(false);
      } else {
        setTicketResult({ ok: false, text: res?.error || 'Impossible d’envoyer le ticket pour le moment.' });
      }
    } catch (e: any) {
      setTicketResult({ ok: false, text: e?.message || 'Erreur lors de l’envoi vers Astral Hub.' });
    } finally {
      setSendingTicket(false);
    }
  };

  const openTicketDetail = async (t: SavedTicket) => {
    setSelectedTicket(t);
    setTicketDetail({ messages: [], loading: true });
    try {
      const res = await api?.supportGetTicket?.({
        ticketId: t.ticketId,
        trackingToken: t.trackingToken,
      });
      if (res?.ok || res?.ticket || Array.isArray(res?.messages) || Array.isArray(res?.replies)) {
        const msgs: TicketMessage[] = res?.ticket?.messages || res?.messages || res?.replies || [];
        const status = res?.ticket?.status || res?.status || t.status || 'open';
        const updatedAt = res?.ticket?.updatedAt || t.updatedAt;
        const messageCount = typeof res?.ticket?.messageCount === 'number' ? res.ticket.messageCount : msgs.length;
        const lastMsg = msgs.length > 0 ? msgs[msgs.length - 1] : undefined;
        setTicketDetail({ status, messages: Array.isArray(msgs) ? msgs : [], loading: false });
        setTickets((prev) => {
          const updated = prev.map((x) =>
            x.ticketId === t.ticketId
              ? {
                  ...x,
                  status,
                  updatedAt,
                  messageCount,
                  lastMessage: lastMsg ? (lastMsg.text ?? lastMsg.message ?? lastMsg.content ?? x.lastMessage) : x.lastMessage,
                  lastAuthorRole: lastMsg?.authorRole || x.lastAuthorRole,
                  lastIsTeam: typeof lastMsg?.isTeam === 'boolean' ? lastMsg.isTeam : x.lastIsTeam,
                }
              : x
          );
          saveTickets(updated);
          return updated;
        });
        setSelectedTicket((cur) => (cur?.ticketId === t.ticketId ? { ...cur, status, updatedAt } : cur));
      } else {
        setTicketDetail({ messages: [], loading: false, error: res?.error || 'Ticket introuvable ou indisponible.' });
      }
    } catch (e: any) {
      setTicketDetail({ messages: [], loading: false, error: e?.message || 'Impossible de charger ce ticket.' });
    }
  };

  const sendTicketReply = async () => {
    if (!selectedTicket || !replyText.trim() || sendingReply) return;
    setSendingReply(true);
    try {
      const trimmed = replyText.trim();
      const res = await api?.supportReplyTicket?.({
        ticketId: selectedTicket.ticketId,
        trackingToken: selectedTicket.trackingToken,
        text: trimmed,
        message: trimmed,
        authorName: userDisplayName || undefined,
      });
      if (res?.ok || res?.success) {
        setReplyText('');
        await openTicketDetail(selectedTicket);
        void syncAllTickets();
      } else {
        setTicketDetail((prev) => ({ ...prev, error: res?.error || 'Échec de l’envoi de votre réponse.' }));
      }
    } catch (e: any) {
      setTicketDetail((prev) => ({ ...prev, error: e?.message || 'Erreur réseau.' }));
    } finally {
      setSendingReply(false);
    }
  };

  const categoryLabel = (c: SavedTicket['category']) =>
    c === 'bug' ? 'Bug' : c === 'suggestion' ? 'Suggestion' : 'Assistance';

  const statusChip = (st?: string) => {
    const s = (st || 'open').toLowerCase();
    if (s === 'waiting_user' || s === 'pending' || s === 'waiting') return { cls: 'warn', label: 'Attente client' };
    if (s === 'in_progress') return { cls: 'acc', label: 'En cours' };
    if (s === 'resolved') return { cls: 'ok', label: 'Résolu' };
    if (s === 'closed') return { cls: '', label: 'Fermé' };
    return { cls: 'acc', label: 'Ouvert' };
  };

  const formatMsgTime = (ts?: string | number) => {
    if (!ts) return '';
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  };

  return (
    <div className="page-scroll">
      <div className="page" style={{ paddingBottom: 56 }}>
        {/* En-tête */}
        <div className="page-header" style={{ marginBottom: 16 }}>
          <div>
            <h1>Support &amp; Assistance</h1>
            <p className="sub">Échangez avec Eva, signalez un problème ou suivez vos demandes auprès de l’équipe Astral.</p>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => api?.openExternal?.('https://vanguardcore.astraltechnologie.fr/')}
            >
              <ExternalLink size={13} />
              <span>Site officiel</span>
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => api?.openExternal?.('https://www.astraltechnologie.fr/')}
            >
              <ExternalLink size={13} />
              <span>Astral Hub</span>
            </button>
          </div>
        </div>

        {/* Navigation interne segmentée */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginBottom: 16, flexWrap: 'wrap' }}>
          <div className="support-seg" role="tablist" aria-label="Sections du support">
            <button
              type="button"
              role="tab"
              aria-selected={view === 'eva'}
              className={`support-seg-btn ${view === 'eva' ? 'active' : ''}`}
              onClick={() => setView('eva')}
            >
              <Sparkles size={13} />
              <span>Assistant Eva</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={view === 'ticket'}
              className={`support-seg-btn ${view === 'ticket' ? 'active' : ''}`}
              onClick={() => setView('ticket')}
            >
              <Bug size={13} />
              <span>Ouvrir un ticket</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={view === 'history'}
              className={`support-seg-btn ${view === 'history' ? 'active' : ''}`}
              onClick={() => setView('history')}
            >
              <Inbox size={13} />
              <span>Mes tickets</span>
              {tickets.length > 0 && (
                <span className="support-seg-count">{tickets.length}</span>
              )}
            </button>
          </div>

          <span className="chip" style={{ fontSize: 10.5 }}>
            <CheckCircle2 size={11} /> Connecté à Astral Hub
          </span>
        </div>

        {/* Vue 1 : Assistant Eva plein écran */}
        {view === 'eva' && (
          <div className="card" style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 14, minHeight: 500 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, paddingBottom: 12, borderBottom: '1px solid var(--line)' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                <div
                  style={{
                    width: 40,
                    height: 40,
                    borderRadius: '50%',
                    background: 'var(--bg)',
                    border: '1px solid rgba(var(--a1r), 0.30)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    color: 'var(--a1)',
                    flexShrink: 0,
                    padding: 5,
                  }}
                >
                  {evaLogoBroken ? (
                    <Sparkles size={17} />
                  ) : (
                    <img
                      src={EVA_LOGO_URL}
                      alt="Logo E.V.A"
                      onError={() => setEvaLogoBroken(true)}
                      style={{ width: '100%', height: '100%', objectFit: 'contain' }}
                    />
                  )}
                </div>
                <div>
                  <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--text)' }}>Assistant Support E.V.A</div>
                  <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                    Aide Vanguard Core, FAQ &amp; statut live · Sans engagement commercial.
                  </div>
                </div>
              </div>

              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                <button type="button" className="btn btn-secondary btn-sm" onClick={handleEscalateFromEva}>
                  <MessageSquare size={13} />
                  <span>Parler à l’équipe humaine</span>
                </button>
                {messages.length > 0 && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => { setMessages([]); setSuggestHuman(false); }}
                    title="Nouvelle conversation"
                  >
                    <RotateCcw size={13} />
                    <span>Réinitialiser</span>
                  </button>
                )}
              </div>
            </div>

            <div
              style={{
                flex: 1,
                minHeight: 380,
                maxHeight: 'calc(100vh - 340px)',
                overflowY: 'auto',
                background: 'var(--bg)',
                border: '1px solid var(--line)',
                borderRadius: 'var(--r-md)',
                padding: 16,
                display: 'flex',
                flexDirection: 'column',
                gap: 12,
              }}
            >
              {messages.length === 0 ? (
                <div style={{ margin: 'auto', textAlign: 'center', maxWidth: 460, display: 'flex', flexDirection: 'column', gap: 16 }}>
                  <div
                    style={{
                      width: 56,
                      height: 56,
                      borderRadius: '50%',
                      background: 'var(--surface)',
                      border: '1px solid rgba(var(--a1r), 0.28)',
                      display: 'grid',
                      placeItems: 'center',
                      margin: '0 auto',
                      color: 'var(--a1)',
                      padding: 8,
                    }}
                  >
                    {evaLogoBroken ? (
                      <LifeBuoy size={22} />
                    ) : (
                      <img
                        src={EVA_LOGO_URL}
                        alt="E.V.A"
                        onError={() => setEvaLogoBroken(true)}
                        style={{ width: '100%', height: '100%', objectFit: 'contain' }}
                      />
                    )}
                  </div>
                  <div>
                    <div style={{ fontSize: 14.5, fontWeight: 700, color: 'var(--text)', marginBottom: 4 }}>
                      Comment puis-je vous aider ?
                    </div>
                    <div style={{ fontSize: 12.2, color: 'var(--muted)', lineHeight: 1.55 }}>
                      E.V.A répond à vos questions sur le coffre-fort, le VPN, les mises à jour et l’overlay FPS (statut en direct). Pour une intervention humaine ou un bug précis, cliquez sur « Parler à l’équipe humaine ».
                    </div>
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, textAlign: 'left' }}>
                    {SUGGESTIONS.map((s) => (
                      <button
                        key={s}
                        type="button"
                        className="support-suggestion"
                        onClick={() => sendToEva(s)}
                      >
                        {s}
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                <>
                  {messages.map((m, idx) => (
                    <div
                      key={idx}
                      style={{
                        alignSelf: m.role === 'user' ? 'flex-end' : 'flex-start',
                        maxWidth: m.role === 'user' ? '78%' : '86%',
                        padding: '10px 14px',
                        borderRadius: 12,
                        fontSize: 12.5,
                        lineHeight: 1.55,
                        background: m.role === 'user' ? 'rgba(var(--a1r), 0.16)' : 'var(--surface)',
                        border: `1px solid ${m.role === 'user' ? 'rgba(var(--a1r), 0.34)' : 'var(--line)'}`,
                        color: 'var(--text)',
                        whiteSpace: 'pre-line',
                        wordBreak: 'break-word',
                        overflowWrap: 'anywhere',
                      }}
                    >
                      {m.content}
                      {m.role === 'assistant' && m.truncated && (
                        <div style={{ marginTop: 8, fontSize: 11, color: 'var(--muted)', fontStyle: 'italic' }}>
                          Réponse abrégée — demandez la suite ou ouvrez un ticket si besoin.
                        </div>
                      )}
                    </div>
                  ))}
                  {sendingChat && (
                    <div style={{ alignSelf: 'flex-start', fontSize: 12, color: 'var(--muted)', padding: '6px 10px' }}>
                      Eva rédige une réponse…
                    </div>
                  )}
                  {suggestHuman && (
                    <div
                      style={{
                        padding: '10px 14px',
                        borderRadius: 'var(--r-sm)',
                        background: 'rgba(var(--a1r), 0.08)',
                        border: '1px solid rgba(var(--a1r), 0.28)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 12,
                        fontSize: 12,
                      }}
                    >
                      <span>Souhaitez-vous transmettre cette conversation à l’équipe humaine ?</span>
                      <button type="button" className="btn btn-primary btn-sm" onClick={handleEscalateFromEva}>
                        Ouvrir un ticket
                      </button>
                    </div>
                  )}
                  <div ref={endRef} />
                </>
              )}
            </div>

            <div style={{ display: 'flex', gap: 10 }}>
              <input
                type="text"
                className="input"
                placeholder="Écrivez votre question à Eva…"
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    sendToEva(input);
                  }
                }}
                style={{ flex: 1 }}
              />
              <button
                type="button"
                className="btn btn-primary"
                disabled={sendingChat || !input.trim()}
                onClick={() => sendToEva(input)}
                style={{ borderRadius: 999, padding: '0 18px' }}
              >
                <Send size={14} />
                <span>Envoyer</span>
              </button>
            </div>
          </div>
        )}

        {/* Vue 2 : Formulaire de ticket structuré */}
        {view === 'ticket' && (
          <div className="card" style={{ padding: 24, maxWidth: 760, display: 'flex', flexDirection: 'column', gap: 16 }}>
            <div style={{ paddingBottom: 12, borderBottom: '1px solid var(--line)' }}>
              <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--text)' }}>Ouvrir un ticket auprès de l’équipe Astral</div>
              <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 3 }}>
                Votre demande sera visible dans « Mes tickets » pour suivre les réponses de l’équipe.
              </div>
            </div>

            <div>
              <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--muted)', marginBottom: 8 }}>Type de demande</div>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {([
                  ['bug', 'Bug logiciel'],
                  ['assistance', 'Assistance'],
                  ['suggestion', 'Suggestion'],
                ] as const).map(([val, lbl]) => (
                  <button
                    key={val}
                    type="button"
                    className={`btn btn-sm ${category === val ? 'btn-primary' : 'btn-secondary'}`}
                    onClick={() => setCategory(val)}
                    style={{ borderRadius: 999 }}
                  >
                    {lbl}
                  </button>
                ))}
              </div>
            </div>

            <div className="support-ticket-grid">
              <div>
                <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--muted)', marginBottom: 6 }}>Sujet</div>
                <input
                  type="text"
                  className="input"
                  placeholder="Ex : Problème d'affichage ou crash"
                  value={subject}
                  onChange={(e) => setSubject(e.target.value)}
                  style={{ width: '100%' }}
                />
              </div>
              <div>
                <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--muted)', marginBottom: 6 }}>Email de suivi (optionnel)</div>
                <input
                  type="email"
                  className="input"
                  placeholder="vous@exemple.fr"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  style={{ width: '100%' }}
                />
              </div>
            </div>

            <div>
              <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--muted)', marginBottom: 6 }}>Description détaillée</div>
              <textarea
                className="input"
                rows={6}
                placeholder="Expliquez ce que vous faisiez, le comportement observé et les étapes pour reproduire le problème…"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                style={{ width: '100%', resize: 'vertical', fontFamily: 'inherit', lineHeight: 1.5 }}
              />
            </div>

            <label style={{ display: 'inline-flex', alignItems: 'flex-start', gap: 10, fontSize: 12.2, color: 'var(--text)', cursor: 'pointer', lineHeight: 1.45 }}>
              <input type="checkbox" className="cb" style={{ marginTop: 2 }} checked={includeDiag} onChange={(e) => setIncludeDiag(e.target.checked)} />
              <span>
                Partager les infos techniques de base (version de Vanguard et de Windows)
                <span style={{ display: 'block', fontSize: 11, color: 'var(--dim)', marginTop: 2 }}>
                  Aide l’équipe à identifier le problème plus vite — aucun fichier ni donnée personnelle n’est envoyé.
                </span>
              </span>
            </label>

            {ticketResult && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  padding: '11px 14px',
                  borderRadius: 'var(--r-sm)',
                  fontSize: 12.2,
                  color: ticketResult.ok ? 'var(--ok)' : 'var(--bad)',
                  background: ticketResult.ok ? 'rgba(104,184,148,0.10)' : 'rgba(223,133,133,0.10)',
                  border: `1px solid ${ticketResult.ok ? 'rgba(104,184,148,0.30)' : 'rgba(223,133,133,0.30)'}`,
                }}
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                  {ticketResult.ok ? <CheckCircle2 size={15} /> : <AlertTriangle size={15} />}
                  {ticketResult.text}
                </span>
                {ticketResult.ok && tickets.length > 0 && (
                  <button type="button" className="btn btn-secondary btn-xs" onClick={() => setView('history')}>
                    Voir mes tickets
                  </button>
                )}
              </div>
            )}

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10, paddingTop: 4 }}>
              <button type="button" className="btn btn-ghost" onClick={() => setView('eva')}>
                Retour à Eva
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={sendingTicket || !subject.trim() || !description.trim()}
                onClick={handleSubmitTicket}
                style={{ borderRadius: 999, padding: '0 20px' }}
              >
                <Send size={13} />
                <span>{sendingTicket ? 'Transmission…' : 'Envoyer le ticket'}</span>
              </button>
            </div>
          </div>
        )}

        {/* Vue 3 : Suivi des tickets */}
        {view === 'history' && (
          <div className="support-history-grid">
            <div className="card" style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4, gap: 6 }}>
                <b style={{ fontSize: 12.5, color: 'var(--text)' }}>Demandes locales</b>
                <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                  {tickets.length > 0 && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-xs"
                      disabled={syncingTickets}
                      onClick={() => void syncAllTickets()}
                      title="Synchroniser les statuts"
                    >
                      <RefreshCw size={12} className={syncingTickets ? 'spin' : ''} />
                    </button>
                  )}
                  <button type="button" className="btn btn-ghost btn-xs" onClick={() => setView('ticket')}>
                    <Plus size={12} /> Nouveau
                  </button>
                </div>
              </div>
              {tickets.length === 0 ? (
                <div style={{ padding: '24px 12px', textAlign: 'center', fontSize: 12, color: 'var(--muted)' }}>
                  Aucun ticket envoyé depuis cet appareil.
                </div>
              ) : (
                tickets.map((t) => {
                  const active = selectedTicket?.ticketId === t.ticketId;
                  const sc = statusChip(t.status);
                  return (
                    <button
                      key={t.ticketId}
                      type="button"
                      onClick={() => openTicketDetail(t)}
                      style={{
                        textAlign: 'left',
                        padding: '10px 12px',
                        borderRadius: 'var(--r-sm)',
                        cursor: 'pointer',
                        background: active ? 'rgba(var(--a1r), 0.12)' : 'var(--bg)',
                        border: `1px solid ${active ? 'var(--a1)' : 'var(--line)'}`,
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 5,
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                        <span style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {t.subject}
                        </span>
                        <span className={`chip ${sc.cls}`} style={{ fontSize: 9.5, flexShrink: 0 }}>{sc.label}</span>
                      </div>
                      {t.lastMessage && (
                        <div style={{ fontSize: 11, color: 'var(--muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {t.lastIsTeam ? <span style={{ color: 'var(--a1)', fontWeight: 600 }}>Équipe : </span> : null}
                          {t.lastMessage}
                        </div>
                      )}
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10.5, color: 'var(--muted)' }}>
                        <span>{categoryLabel(t.category)} · #{t.ticketId.slice(0, 8)}</span>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                          <Clock size={10} />
                          {new Date(t.updatedAt || t.createdAt).toLocaleDateString('fr-FR')}
                        </span>
                      </div>
                    </button>
                  );
                })
              )}
            </div>

            <div className="card" style={{ padding: 20, minHeight: 360, display: 'flex', flexDirection: 'column', gap: 14 }}>
              {!selectedTicket ? (
                <div style={{ margin: 'auto', textAlign: 'center', fontSize: 12.5, color: 'var(--muted)' }}>
                  Sélectionnez un ticket à gauche pour consulter son statut et les réponses de l’équipe Astral.
                </div>
              ) : (
                <>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, paddingBottom: 12, borderBottom: '1px solid var(--line)' }}>
                    <div>
                      <div style={{ fontSize: 14.5, fontWeight: 700, color: 'var(--text)' }}>{selectedTicket.subject}</div>
                      <div className="mono" style={{ fontSize: 11, color: 'var(--muted)', marginTop: 2 }}>
                        Ticket #{selectedTicket.ticketId} · {categoryLabel(selectedTicket.category)}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      disabled={ticketDetail.loading}
                      onClick={() => openTicketDetail(selectedTicket)}
                    >
                      <RefreshCw size={13} className={ticketDetail.loading ? 'spin' : ''} />
                      <span>Actualiser</span>
                    </button>
                  </div>

                  {ticketDetail.error && (
                    <div className="state-error" style={{ fontSize: 12 }}>
                      <AlertTriangle size={14} /> {ticketDetail.error}
                    </div>
                  )}

                  <div style={{ flex: 1, minHeight: 180, maxHeight: 300, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 10, background: 'var(--bg)', border: '1px solid var(--line)', borderRadius: 'var(--r-sm)', padding: 14 }}>
                    {ticketDetail.loading ? (
                      <div style={{ margin: 'auto', fontSize: 12, color: 'var(--muted)' }}>Chargement des réponses…</div>
                    ) : ticketDetail.messages.length === 0 ? (
                      <div style={{ margin: 'auto', fontSize: 12, color: 'var(--muted)', textAlign: 'center' }}>
                        En attente de réponse de l’équipe Astral. Vous pouvez ajouter une précision ci-dessous.
                      </div>
                    ) : (
                      ticketDetail.messages.map((m, i) => {
                        const isTeam =
                          m.isTeam === true ||
                          m.authorRole === 'team' ||
                          m.authorRole === 'agent' ||
                          m.authorRole === 'eva' ||
                          m.role === 'staff' ||
                          m.role === 'admin' ||
                          m.from === 'team';
                        const authorLabel =
                          m.authorName ||
                          m.author ||
                          (isTeam ? 'Équipe Astral' : userDisplayName || 'Vous');
                        const bodyText = m.text ?? m.message ?? m.content ?? '';
                        const timeLabel = formatMsgTime(m.createdAt);
                        return (
                          <div
                            key={m.id || i}
                            style={{
                              alignSelf: isTeam ? 'flex-start' : 'flex-end',
                              maxWidth: '82%',
                              padding: '9px 13px',
                              borderRadius: 11,
                              background: isTeam ? 'var(--surface)' : 'rgba(var(--a1r), 0.14)',
                              border: `1px solid ${isTeam ? 'rgba(var(--a1r), 0.28)' : 'rgba(var(--a1r), 0.30)'}`,
                              fontSize: 12.2,
                              lineHeight: 1.5,
                              color: 'var(--text)',
                              whiteSpace: 'pre-line',
                              wordBreak: 'break-word',
                              overflowWrap: 'anywhere',
                            }}
                          >
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, fontSize: 10.5, fontWeight: 700, color: isTeam ? 'var(--a1)' : 'var(--muted)', marginBottom: 3 }}>
                              <span>{authorLabel}</span>
                              {timeLabel && <span style={{ fontWeight: 400, opacity: 0.78 }}>{timeLabel}</span>}
                            </div>
                            {bodyText}
                          </div>
                        );
                      })
                    )}
                  </div>

                  <div style={{ display: 'flex', gap: 8 }}>
                    <input
                      type="text"
                      className="input"
                      placeholder="Ajouter une réponse au ticket…"
                      value={replyText}
                      onChange={(e) => setReplyText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          sendTicketReply();
                        }
                      }}
                      style={{ flex: 1 }}
                    />
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={sendingReply || !replyText.trim()}
                      onClick={sendTicketReply}
                      style={{ borderRadius: 999, padding: '0 16px' }}
                    >
                      <Send size={13} />
                      <span>{sendingReply ? '…' : 'Répondre'}</span>
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
