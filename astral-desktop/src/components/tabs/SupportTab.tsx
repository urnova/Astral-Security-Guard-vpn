import { useState, useEffect, useRef } from 'react';
import {
  LifeBuoy, Send, Bug, Activity, ExternalLink, CheckCircle2, AlertTriangle, Sparkles, MessageSquare
} from 'lucide-react';

const api = (window as any).vanguard;

interface ChatMsg {
  role: 'user' | 'assistant';
  content: string;
}

const SUGGESTIONS = [
  'Mon coffre-fort ne s’ouvre pas',
  'Comment configurer le VPN OpenVPN ?',
  'Comment activer le mode Performance ?',
  'Mes notifications Windows n’apparaissent pas',
];

export default function SupportTab() {
  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [input, setInput] = useState('');
  const [sendingChat, setSendingChat] = useState(false);
  const [suggestHuman, setSuggestHuman] = useState(false);
  const endRef = useRef<HTMLDivElement | null>(null);

  // Ticket humain / Bug
  const [category, setCategory] = useState<'bug' | 'assistance' | 'suggestion'>('bug');
  const [subject, setSubject] = useState('');
  const [email, setEmail] = useState('');
  const [description, setDescription] = useState('');
  const [includeDiag, setIncludeDiag] = useState(true);
  const [sendingTicket, setSendingTicket] = useState(false);
  const [ticketResult, setTicketResult] = useState<{ ok: boolean; text: string } | null>(null);

  // Télémétrie opt-in stricte
  const [telemetryConsent, setTelemetryConsent] = useState(false);
  const [telemetryStatus, setTelemetryStatus] = useState('');
  const [testingTelemetry, setTestingTelemetry] = useState(false);

  useEffect(() => {
    api?.getProfile?.().then((p: any) => {
      if (typeof p?.telemetryConsent === 'boolean') setTelemetryConsent(p.telemetryConsent);
    }).catch(() => {});
  }, []);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, sendingChat]);

  const sendToEva = async (textRaw: string) => {
    const msg = textRaw.trim();
    if (!msg || sendingChat) return;
    setInput('');
    const nextHist: ChatMsg[] = [...messages, { role: 'user', content: msg }];
    setMessages(nextHist);
    setSendingChat(true);
    try {
      const res = await api?.supportChat?.({ message: msg, history: nextHist });
      const reply = res?.reply || res?.message || res?.answer || res?.error || 'Eva est temporairement indisponible.';
      if (res?.suggestHuman) setSuggestHuman(true);
      setMessages((prev) => [...prev, { role: 'assistant', content: String(reply) }]);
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
    document.getElementById('support-ticket-card')?.scrollIntoView({ behavior: 'smooth' });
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
        email: email.trim() || undefined,
        userEmail: email.trim() || undefined,
        message: description.trim(),
        includeDiagnostics: includeDiag,
        sendAsTelemetryError: category === 'bug',
        evaTranscript: messages.length > 0 ? messages : undefined,
      });
      if (res?.ok || res?.success || res?.ticketId || res?.id) {
        const ref = res?.ticketId || res?.id;
        setTicketResult({
          ok: true,
          text: ref
            ? `Ticket créé (${ref}). L’équipe Astral vous répondra prochainement.`
            : 'Signalement transmis à Astral Hub. Merci pour votre retour !',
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

  const toggleTelemetry = async () => {
    const next = !telemetryConsent;
    setTelemetryConsent(next);
    setTelemetryStatus('');
    await api?.saveUserProfile?.({ telemetryConsent: next });
  };

  const testTelemetry = async () => {
    setTestingTelemetry(true);
    setTelemetryStatus('Envoi du signal test…');
    try {
      const r = await api?.sendTelemetryEvent?.({ name: 'support_tab_ping' });
      setTelemetryStatus(r?.ok || r?.success ? 'Signal reçu par Astral Hub.' : (r?.error || 'Échec de l’envoi.'));
    } catch (e: any) {
      setTelemetryStatus(e?.message || 'Service indisponible.');
    } finally {
      setTestingTelemetry(false);
    }
  };

  return (
    <div className="pane-scroll">
      <div className="page-header">
        <div>
          <h1>Support &amp; Télémétrie</h1>
          <p>Discutez avec Eva, ouvrez un ticket humain ou gérez vos préférences de diagnostic.</p>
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

      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1.15fr) minmax(0, 1fr)', gap: 16, alignItems: 'start' }}>
        {/* Chat Support Eva */}
        <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 12, minHeight: 420 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <div
                style={{
                  width: 34,
                  height: 34,
                  borderRadius: '50%',
                  background: 'rgba(var(--a1r), 0.14)',
                  border: '1px solid rgba(var(--a1r), 0.30)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  color: 'var(--a1)',
                }}
              >
                <Sparkles size={16} />
              </div>
              <div>
                <div style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--text)' }}>Assistant Support Eva</div>
                <div style={{ fontSize: 11, color: 'var(--muted)' }}>Réponses instantanées basées sur l’état live de Vanguard Core</div>
              </div>
            </div>
            {messages.length > 0 && (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={handleEscalateFromEva}
                style={{ fontSize: 11 }}
              >
                <MessageSquare size={12} />
                <span>Créer un ticket</span>
              </button>
            )}
          </div>

          <div
            style={{
              flex: 1,
              minHeight: 230,
              maxHeight: 330,
              overflowY: 'auto',
              background: 'var(--bg)',
              border: '1px solid var(--line)',
              borderRadius: 'var(--r-sm)',
              padding: 12,
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
            }}
          >
            {messages.length === 0 ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12, margin: 'auto', textAlign: 'center', maxWidth: 340 }}>
                <LifeBuoy size={28} style={{ color: 'var(--a1)', margin: '0 auto', opacity: 0.85 }} />
                <div style={{ fontSize: 12.5, color: 'var(--muted)', lineHeight: 1.5 }}>
                  Posez une question sur le coffre-fort, le VPN, la Sentinelle, les mises à jour ou un bug.
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, justifyContent: 'center' }}>
                  {SUGGESTIONS.map((s) => (
                    <button
                      key={s}
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => sendToEva(s)}
                      style={{ fontSize: 11, borderRadius: 999, border: '1px solid var(--line)' }}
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
                      maxWidth: '86%',
                      padding: '9px 12px',
                      borderRadius: 12,
                      fontSize: 12.2,
                      lineHeight: 1.5,
                      background: m.role === 'user' ? 'rgba(var(--a1r), 0.16)' : 'var(--surface)',
                      border: `1px solid ${m.role === 'user' ? 'rgba(var(--a1r), 0.34)' : 'var(--line)'}`,
                      color: 'var(--text)',
                      whiteSpace: 'pre-wrap',
                    }}
                  >
                    {m.content}
                  </div>
                ))}
                {sendingChat && (
                  <div style={{ alignSelf: 'flex-start', fontSize: 11.5, color: 'var(--muted)', padding: '4px 8px' }}>
                    Eva rédige une réponse…
                  </div>
                )}
                {suggestHuman && (
                  <div
                    style={{
                      padding: '10px 12px',
                      borderRadius: 'var(--r-sm)',
                      background: 'rgba(var(--a1r), 0.08)',
                      border: '1px solid rgba(var(--a1r), 0.28)',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10,
                      fontSize: 11.5,
                    }}
                  >
                    <span>Souhaitez-vous escalader cette conversation vers un humain ?</span>
                    <button type="button" className="btn btn-primary btn-sm" onClick={handleEscalateFromEva}>
                      Pré-remplir le ticket
                    </button>
                  </div>
                )}
                <div ref={endRef} />
              </>
            )}
          </div>

          <div style={{ display: 'flex', gap: 8 }}>
            <input
              type="text"
              className="input"
              placeholder="Écrivez votre message à Eva…"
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
              style={{ borderRadius: 999, padding: '0 16px' }}
            >
              <Send size={14} />
              <span>Envoyer</span>
            </button>
          </div>
        </div>

        {/* Colonne droite : Ticket + Télémétrie */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div id="support-ticket-card" className="card" style={{ display: 'flex', flexDirection: 'column', gap: 11 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
              <Bug size={16} style={{ color: 'var(--a1)' }} />
              <div style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--text)' }}>Ouvrir un ticket / Signaler un bug</div>
            </div>

            <div style={{ display: 'flex', gap: 6 }}>
              {([
                ['bug', 'Bug logiciel'],
                ['assistance', 'Assistance'],
                ['suggestion', 'Suggestion'],
              ] as const).map(([val, lbl]) => (
                <button
                  key={val}
                  type="button"
                  className={`btn btn-sm ${category === val ? 'btn-primary' : 'btn-ghost'}`}
                  onClick={() => setCategory(val)}
                  style={{ borderRadius: 999, fontSize: 11.5 }}
                >
                  {lbl}
                </button>
              ))}
            </div>

            <input
              type="text"
              className="input"
              placeholder="Sujet court (ex : Problème d'affichage ou crash)"
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
            />
            <input
              type="email"
              className="input"
              placeholder="Votre email de contact (optionnel pour le suivi)"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
            <textarea
              className="input"
              rows={4}
              placeholder="Décrivez précisément le problème et les étapes pour le reproduire…"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              style={{ resize: 'vertical', fontFamily: 'inherit' }}
            />

            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 11.5, color: 'var(--muted)', cursor: 'pointer' }}>
              <input type="checkbox" className="cb" checked={includeDiag} onChange={(e) => setIncludeDiag(e.target.checked)} />
              <span>Joindre le résumé technique (version &amp; plateforme Windows uniquement)</span>
            </label>

            {ticketResult && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  padding: '9px 12px',
                  borderRadius: 'var(--r-sm)',
                  fontSize: 11.8,
                  color: ticketResult.ok ? 'var(--ok)' : 'var(--bad)',
                  background: ticketResult.ok ? 'rgba(104,184,148,0.10)' : 'rgba(223,133,133,0.10)',
                  border: `1px solid ${ticketResult.ok ? 'rgba(104,184,148,0.28)' : 'rgba(223,133,133,0.28)'}`,
                }}
              >
                {ticketResult.ok ? <CheckCircle2 size={14} /> : <AlertTriangle size={14} />}
                <span>{ticketResult.text}</span>
              </div>
            )}

            <button
              type="button"
              className="btn btn-primary"
              disabled={sendingTicket || !subject.trim() || !description.trim()}
              onClick={handleSubmitTicket}
              style={{ alignSelf: 'flex-end', borderRadius: 999, padding: '0 18px' }}
            >
              <Send size={13} />
              <span>{sendingTicket ? 'Transmission…' : 'Envoyer le ticket'}</span>
            </button>
          </div>

          <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
                <Activity size={16} style={{ color: 'var(--a1)' }} />
                <div>
                  <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--text)' }}>Télémétrie d’amélioration (opt-in)</div>
                  <div style={{ fontSize: 11, color: 'var(--muted)' }}>
                    Désactivée par défaut. Aucun fichier personnel ni secret n’est transmis.
                  </div>
                </div>
              </div>
              <button
                type="button"
                className={`sw ${telemetryConsent ? 'on' : ''}`}
                role="switch"
                aria-checked={telemetryConsent}
                onClick={toggleTelemetry}
              />
            </div>

            {telemetryConsent && (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, paddingTop: 6, borderTop: '1px solid var(--line)' }}>
                <span style={{ fontSize: 11.3, color: telemetryStatus ? 'var(--a1)' : 'var(--muted)' }}>
                  {telemetryStatus || 'Consentement actif : statistiques anonymes vers Astral Hub.'}
                </span>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={testingTelemetry}
                  onClick={testTelemetry}
                  style={{ borderRadius: 999 }}
                >
                  {testingTelemetry ? '…' : 'Tester'}
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
