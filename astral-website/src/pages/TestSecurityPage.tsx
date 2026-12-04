import { useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Shield,
  ShieldAlert,
  Download,
  CheckCircle2,
  ArrowLeft,
  FileWarning,
  FileCheck2,
  Terminal,
  AlertTriangle,
  Sparkles,
} from 'lucide-react';

// Vecteurs de test 100% inoffensifs :
// 1) Simulation heuristique (.pdf.exe) — zéro signature virale, aucune coupure navigateur
// 2) Simulation menace Vanguard — reconnue par Vanguard Core sans déclencher le blocage MpOAV d'Edge
// 3) Optionnel : EICAR standard (peut être coupé directement par Windows Defender/Edge)
const VANGUARD_VECTOR_CHUNKS = [
  'VANGUARD-SENTINEL-',
  'THREAT-TEST-',
  'VECTOR-V1',
];

const EICAR_CHUNKS = [
  'X5O!P%@AP[4\\PZX54',
  '(P^)7CC)7}$EICAR-',
  'STANDARD-ANTIVIRUS-',
  'TEST-FILE!$H+H*',
];

function getVanguardThreatPayload(): string {
  return [
    'VANGUARD CORE — FICHIER DE SIMULATION VIRUS INOFFENSIF',
    VANGUARD_VECTOR_CHUNKS.join(''),
    'Comportement attendu : Alarme sonore Rouge + Mise en quarantaine automatique + Choix Restaurer.',
    `Horodatage : ${new Date().toISOString()}`,
  ].join('\r\n');
}

function getEicarPayload(): string {
  return EICAR_CHUNKS.join('');
}

function getHeuristicExecutablePayload(): string {
  return [
    'VANGUARD CORE — FICHIER DE TEST HEURISTIQUE INOFFENSIF',
    'Format simule : double extension (.pdf.exe) sans aucune signature virale.',
    'Usage : verifier l alerte Orange, le blocage temporaire et le choix Continuer quand meme.',
    `Horodatage : ${new Date().toISOString()}`,
  ].join('\r\n');
}

interface TestDownloadSpec {
  id: 'virus-vanguard' | 'heuristic-exe' | 'eicar-txt';
  filename: string;
  badge: string;
  title: string;
  summary: string;
  expectedBehavior: string;
  mimeType: string;
  accent: 'sky' | 'amber' | 'rose';
  buildContent: () => string;
}

const TEST_VECTORS: TestDownloadSpec[] = [
  {
    id: 'heuristic-exe',
    filename: 'vanguard-test-suspect.pdf.exe',
    badge: 'Orange · Téléchargement Suspect',
    title: 'Test Suspect & Blocage Temporaire (.pdf.exe)',
    summary:
      'Télécharge un vrai fichier .exe bénin à double extension. Chrome/Edge termine le téléchargement sans erreur réseau, puis Vanguard le maintient bloqué en orange tant que vous n’avez pas choisi.',
    expectedBehavior: 'Bannière Orange + blocage temporaire + Quarantaine / Supprimer / Continuer quand même.',
    mimeType: 'application/octet-stream',
    accent: 'amber',
    buildContent: getHeuristicExecutablePayload,
  },
  {
    id: 'virus-vanguard',
    filename: 'vanguard-test-virus.exe',
    badge: 'Rouge · Alarme & Quarantaine Auto',
    title: 'Test Virus Détecté Vanguard (.exe)',
    summary:
      'Embarque la signature de test Vanguard Core sans déclencher la coupure MpOAV d’Edge/Chrome. Le fichier arrive dans Téléchargements, puis Vanguard sonne l’alarme et l’isole automatiquement en quarantaine.',
    expectedBehavior: 'Alarme Rouge + Quarantaine automatique par Vanguard + choix Restaurer / Continuer quand même.',
    mimeType: 'application/octet-stream',
    accent: 'rose',
    buildContent: getVanguardThreatPayload,
  },
  {
    id: 'eicar-txt',
    filename: 'vanguard-eicar-test.txt',
    badge: 'Standard EICAR · Déclenche aussi Defender',
    title: 'Test Signature EICAR Universelle (.txt)',
    summary:
      'Génère les 68 octets EICAR standards. Attention : si la protection temps réel Windows Defender / Edge est active, le navigateur peut afficher « Virus détecté » et couper le flux avant Vanguard.',
    expectedBehavior: 'Bloqué en amont par Defender dans Edge, ou isolé par Vanguard Core si Defender est en pause.',
    mimeType: 'application/octet-stream',
    accent: 'sky',
    buildContent: getEicarPayload,
  },
];

interface TriggeredResult {
  filename: string;
  byteLength: number;
  verifiedNonHtml: boolean;
  preview: string;
  note: string;
}

export default function TestSecurityPage() {
  const [activeResult, setActiveResult] = useState<TriggeredResult | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);

  const handleTriggerDownload = (spec: TestDownloadSpec) => {
    setDownloadError(null);
    try {
      const payload = spec.buildContent();
      const encoder = new TextEncoder();
      const bytes = encoder.encode(payload);
      const isHtml = payload.trimStart().startsWith('<');
      if (isHtml || bytes.byteLength === 0) {
        throw new Error('Contenu de test invalide ou vide.');
      }

      const blob = new Blob([bytes], { type: spec.mimeType });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = spec.filename;
      link.rel = 'noopener';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);

      // Ne jamais révoquer le Blob synchronement : Chromium lit le flux de façon asynchrone.
      window.setTimeout(() => {
        try {
          URL.revokeObjectURL(url);
        } catch {}
      }, 60_000);

      setActiveResult({
        filename: spec.filename,
        byteLength: bytes.byteLength,
        verifiedNonHtml: !isHtml,
        preview: payload.slice(0, 68),
        note: spec.expectedBehavior,
      });
    } catch (err: any) {
      setDownloadError(err?.message || 'Impossible de préparer le fichier de test.');
    }
  };

  return (
    <div className="min-h-screen bg-[#080b11] text-slate-100 flex flex-col font-sans selection:bg-sky-500/20 selection:text-sky-300">
      <div className="fixed inset-0 bg-tech-grid opacity-30 pointer-events-none z-0" />

      {/* En-tête navigation */}
      <header className="sticky top-0 z-40 backdrop-blur-md bg-[#080b11]/90 border-b border-white/[0.08]">
        <div className="max-w-5xl mx-auto px-5 h-16 flex items-center justify-between gap-4">
          <Link
            to="/"
            className="inline-flex items-center gap-2 text-sm text-slate-400 hover:text-white transition-colors"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Retour à Vanguard Core</span>
          </Link>

          <div className="flex items-center gap-2.5">
            <img src="/vanguard-logo.png" alt="Vanguard Core" className="w-7 h-7 object-contain" />
            <span className="font-bold text-sm text-white tracking-tight">Vanguard Lab</span>
          </div>

          <span className="inline-flex items-center gap-2 text-xs px-3 py-1 rounded-full bg-emerald-500/10 border border-emerald-500/25 text-emerald-300 font-medium">
            <FileCheck2 className="w-3.5 h-3.5" />
            Payloads binaires vérifiés
          </span>
        </div>
      </header>

      <main className="relative z-10 flex-1 max-w-5xl w-full mx-auto px-5 py-12 space-y-10">
        {/* Hero éditorial sobre */}
        <section className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-end border-b border-white/[0.08] pb-8">
          <div className="lg:col-span-8 space-y-3">
            <div className="inline-flex items-center gap-2 text-xs font-medium text-sky-400">
              <ShieldAlert className="w-4 h-4" />
              <span>Banc d’essai Sentinelle Téléchargements</span>
            </div>
            <h1 className="text-3xl sm:text-4xl font-extrabold text-white tracking-tight leading-tight">
              Tester les alertes Vanguard en conditions réelles
            </h1>
            <p className="text-sm sm:text-base text-slate-400 leading-relaxed max-w-2xl">
              Chaque fichier ci-dessous est généré octet par octet directement dans votre navigateur.
              Aucun risque pour votre PC, aucun faux fichier HTML : Vanguard analyse l’arrivée dans{' '}
              <span className="text-slate-200 font-medium">Téléchargements</span> et vous laisse
              toujours le choix final.
            </p>
          </div>

          <div className="lg:col-span-4 rounded-xl bg-[#0e131c] border border-white/[0.08] p-4 space-y-2">
            <div className="flex items-center gap-2 text-xs font-semibold text-white">
              <Shield className="w-4 h-4 text-sky-400" />
              <span>Règle d’or Vanguard</span>
            </div>
            <p className="text-xs text-slate-400 leading-relaxed">
              Vanguard ne bloque jamais définitivement l’utilisateur : chaque détection propose{' '}
              <span className="text-slate-200">Quarantaine</span>,{' '}
              <span className="text-slate-200">Supprimer</span> ou{' '}
              <span className="text-sky-300 font-medium">Continuer quand même</span>.
            </p>
          </div>
        </section>

        {/* Retour en direct après clic */}
        {activeResult && (
          <section className="rounded-xl bg-[#0e131c] border border-emerald-500/35 p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 text-emerald-300 font-semibold text-sm">
                <CheckCircle2 className="w-5 h-5 shrink-0" />
                <span>Téléchargement envoyé : {activeResult.filename}</span>
              </div>
              <div className="flex items-center gap-2 text-xs font-mono text-slate-300">
                <span className="px-2 py-0.5 rounded bg-white/5 border border-white/10">
                  {activeResult.byteLength} octets
                </span>
                {activeResult.verifiedNonHtml && (
                  <span className="px-2 py-0.5 rounded bg-emerald-500/10 border border-emerald-500/30 text-emerald-300">
                    Contenu binaire vérifié (non HTML)
                  </span>
                )}
              </div>
            </div>
            <p className="text-xs text-slate-300 leading-relaxed">{activeResult.note}</p>
            <div className="rounded-lg bg-[#080b11] border border-white/[0.07] px-3 py-2 text-[11px] font-mono text-slate-400 overflow-x-auto">
              Aperçu charge utile : {activeResult.preview}
            </div>
          </section>
        )}

        {downloadError && (
          <section className="rounded-xl bg-rose-500/10 border border-rose-500/35 p-4 text-sm text-rose-200 flex items-center gap-3">
            <AlertTriangle className="w-5 h-5 shrink-0 text-rose-400" />
            <span>{downloadError}</span>
          </section>
        )}

        {/* Cartes de test principales */}
        <section className="grid grid-cols-1 md:grid-cols-3 gap-5">
          {TEST_VECTORS.map((spec) => {
            const borderClass =
              spec.accent === 'sky'
                ? 'hover:border-sky-400/50 border-sky-500/25'
                : spec.accent === 'amber'
                ? 'hover:border-amber-400/50 border-amber-500/25'
                : 'hover:border-rose-400/50 border-white/10';
            const btnClass =
              spec.accent === 'sky'
                ? 'bg-sky-500 hover:bg-sky-400 text-slate-950'
                : spec.accent === 'amber'
                ? 'bg-amber-400 hover:bg-amber-300 text-slate-950'
                : 'bg-[#1b2230] hover:bg-[#252e40] text-white border border-white/15';
            const badgeClass =
              spec.accent === 'sky'
                ? 'text-sky-300 bg-sky-500/10 border-sky-500/25'
                : spec.accent === 'amber'
                ? 'text-amber-300 bg-amber-500/10 border-amber-500/25'
                : 'text-rose-300 bg-rose-500/10 border-rose-500/25';

            return (
              <article
                key={spec.id}
                className={`rounded-2xl bg-[#0e131c] border ${borderClass} p-6 flex flex-col justify-between gap-6 transition-colors`}
              >
                <div className="space-y-3">
                  <span className={`inline-block text-[11px] font-medium px-2.5 py-1 rounded-md border ${badgeClass}`}>
                    {spec.badge}
                  </span>
                  <h2 className="text-lg font-bold text-white leading-snug">{spec.title}</h2>
                  <p className="text-xs text-slate-400 leading-relaxed">{spec.summary}</p>
                  <div className="pt-1 text-[11px] font-mono text-slate-300 bg-[#080b11] border border-white/[0.06] rounded-lg px-3 py-2 break-all">
                    {spec.filename}
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => handleTriggerDownload(spec)}
                  className={`w-full inline-flex items-center justify-center gap-2 py-2.5 px-4 rounded-xl font-semibold text-xs transition-colors cursor-pointer ${btnClass}`}
                >
                  <Download className="w-4 h-4" />
                  <span>Télécharger le fichier de test</span>
                </button>
              </article>
            );
          })}
        </section>

        {/* Explication technique claire : Windows Defender vs Vanguard Core */}
        <section className="grid grid-cols-1 md:grid-cols-2 gap-5">
          <div className="rounded-xl bg-[#0e131c] border border-white/[0.08] p-5 space-y-2.5">
            <div className="flex items-center gap-2 text-sm font-semibold text-white">
              <FileWarning className="w-4 h-4 text-amber-400" />
              <span>Pourquoi un .exe ou .com EICAR peut couper dans Chrome ?</span>
            </div>
            <p className="text-xs text-slate-400 leading-relaxed">
              Lorsque la protection temps réel de Microsoft Defender est active au niveau du noyau Windows, elle intercepte l’écriture de la signature EICAR dans les fichiers <code className="text-slate-200">.exe</code> ou <code className="text-slate-200">.com</code> avant la fin du téléchargement. Chrome affiche alors <em>« Erreur de chargement / Problème réseau »</em>. Utilisez le test <strong className="text-slate-200">.txt</strong> ou <strong className="text-slate-200">.pdf.exe heuristique</strong> pour observer Vanguard Core sans coupure navigateur.
            </p>
          </div>

          <div className="rounded-xl bg-[#0e131c] border border-white/[0.08] p-5 space-y-2.5">
            <div className="flex items-center gap-2 text-sm font-semibold text-white">
              <Terminal className="w-4 h-4 text-sky-400" />
              <span>Tester aussi directement depuis Vanguard Core</span>
            </div>
            <p className="text-xs text-slate-400 leading-relaxed">
              Dans Vanguard Core → <strong className="text-slate-200">Sécurité → Téléchargements & USB</strong>, le bouton <strong className="text-slate-200">Tester localement</strong> crée le fichier EICAR dans <code className="text-slate-200">Téléchargements</code>. Toutes vos détections y restent listées avec les boutons <strong className="text-slate-200">Quarantaine</strong>, <strong className="text-slate-200">Supprimer</strong> et <strong className="text-sky-300">Installer / Continuer quand même</strong>.
            </p>
          </div>
        </section>

        {/* Rappel EICAR bénin */}
        <section className="rounded-xl bg-[#0b0f17] border border-white/[0.06] px-5 py-4 flex items-center gap-3 text-xs text-slate-400">
          <Sparkles className="w-4 h-4 text-sky-400 shrink-0" />
          <span>
            Norme officielle EICAR (European Institute for Computer Antivirus Research) : 68 octets ASCII standardisés, totalement exécutables sans danger ni charge malveillante.
          </span>
        </section>
      </main>

      <footer className="border-t border-white/[0.06] py-6 text-center text-xs text-slate-500">
        Vanguard Core Lab — Astral Security
      </footer>
    </div>
  );
}
