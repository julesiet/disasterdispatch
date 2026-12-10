import { useState, useRef, useEffect, useCallback } from 'react';
import {
  type Lang,
  type ZoneSummary,
  type ChatContext,
  type UseChatbotResult,
} from '../hooks/useChatbot';

// ── Types ─────────────────────────────────────────────────────────────────────

export type ChatPanelProps = {
  /** This panel only renders while a location is near an active incident. */
  riskTier: 'evacuate' | 'advisory' | null;
  /** Resident profile id — forwarded to future transport endpoint. */
  residentId?: string | null | undefined;
  /** Language state — controlled externally by the live map. */
  lang: Lang;
  onLangChange: (l: Lang) => void;
  /** All conversation state is owned by the parent via useChatbot(). */
  chatbot: UseChatbotResult;
};

// ── Static data ───────────────────────────────────────────────────────────────

const QUICK_ACTIONS: Record<Lang, string[]> = {
  en: ['Nearby Disasters', 'Transportation Assistance', 'Safety Information', 'Local Resources'],
  es: [
    'Desastres cercanos',
    'Asistencia de transporte',
    'Información de seguridad',
    'Recursos locales',
  ],
};

const UI: Record<
  Lang,
  {
    panelLabel: string;
    title: string;
    subtitle: string;
    switchLang: string;
    newConv: string;
    emsNotice: string;
    convLabel: string;
    emptyState: string;
    sessionHint: string;
    you: string;
    desk: string;
    verifiedZones: (n: number) => string;
    moreZones: (n: number) => string;
    escalation: string;
    inputPlaceholder: string;
    sendBtn: string;
    sendingBtn: string;
    disclaimer: string;
    quickLabel: string;
    severity: string;
    distance: string;
    source: string;
    dataAge: string;
    severityLabel: (s: 'approaching' | 'imminent') => string;
    fresh: string;
    simulated: string;
    coveragePrefix: string;
    freshnessPrefix: string;
  }
> = {
  en: {
    panelLabel: 'Nearby incident AI assistant',
    title: 'AI Safety Assistant',
    subtitle: 'NEARBY INCIDENT GUIDANCE',
    switchLang: 'Switch to Spanish (ES)',
    newConv: 'New conversation',
    emsNotice: 'In an emergency, call 911. This assistant does not replace emergency services.',
    convLabel: 'Conversation',
    emptyState:
      'I can help explain this nearby incident and suggest practical next steps. What would you like to know?',
    sessionHint: 'Resident session active.',
    you: 'YOU',
    desk: 'AI ASSISTANT',
    verifiedZones: (n) => `VERIFIED NEARBY ZONES (${n})`,
    moreZones: (n) => `+${n} more zone(s)`,
    escalation: 'EMERGENCY ALERT — Call 911 if you are in immediate danger.',
    inputPlaceholder: 'Ask the AI Assistant…',
    sendBtn: 'SEND',
    sendingBtn: '…',
    disclaimer:
      'Disaster data limited to the configured monitoring area. Distances are estimates. Absence of reported incidents does not confirm safety.',
    quickLabel: 'Quick actions',
    severity: 'SEVERITY',
    distance: 'DISTANCE',
    source: 'SOURCE',
    dataAge: 'DATA AGE',
    severityLabel: (s) => s,
    fresh: 'FRESH',
    simulated: 'SIMULATED',
    coveragePrefix: '⚠ ',
    freshnessPrefix: '🕐 ',
  },
  es: {
    panelLabel: 'Asistente de IA para incidentes cercanos',
    title: 'Asistente de seguridad IA',
    subtitle: 'ORIENTACIÓN SOBRE EL INCIDENTE CERCANO',
    switchLang: 'Switch to English (EN)',
    newConv: 'Nueva conversación',
    emsNotice:
      'En emergencia, llame al 911. Este asistente no reemplaza los servicios de emergencia.',
    convLabel: 'Conversación',
    emptyState:
      'Puedo explicar este incidente cercano y sugerir pasos prácticos. ¿Qué te gustaría saber?',
    sessionHint: 'Sesión de residente activa.',
    you: 'TÚ',
    desk: 'ASISTENTE IA',
    verifiedZones: (n) => `ZONAS VERIFICADAS CERCANAS (${n})`,
    moreZones: (n) => `+${n} zona(s) más`,
    escalation: 'ALERTA DE EMERGENCIA — Llame al 911 si está en peligro inmediato.',
    inputPlaceholder: 'Pregunta al asistente…',
    sendBtn: 'ENVIAR',
    sendingBtn: '…',
    disclaimer:
      'Datos limitados al área monitoreada. Las distancias son estimadas. La ausencia de incidentes reportados no confirma seguridad.',
    quickLabel: 'Acciones rápidas',
    severity: 'GRAVEDAD',
    distance: 'DISTANCIA',
    source: 'FUENTE',
    dataAge: 'ANTIGÜEDAD',
    severityLabel: (s) => (s === 'imminent' ? 'inminente' : 'aproximándose'),
    fresh: 'RECIENTE',
    simulated: 'SIMULADO',
    coveragePrefix: '⚠ ',
    freshnessPrefix: '🕐 ',
  },
};

// ── Helpers ───────────────────────────────────────────────────────────────────

function fmtDist(m: number): string {
  return m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`;
}

// ── Sub-components ────────────────────────────────────────────────────────────

function GraniteIcon({ size = 20 }: { size?: number }) {
  return (
    <svg
      aria-hidden="true"
      fill="none"
      height={size}
      viewBox="0 0 24 24"
      width={size}
      xmlns="http://www.w3.org/2000/svg"
    >
      <rect fill="#354139" height="24" rx="4" width="24" />
      <path
        d="M6 8h7a3 3 0 0 1 0 6H9v2h4a5 5 0 0 0 0-10H6v2zM9 10h4a1 1 0 0 1 0 2H9v-2z"
        fill="white"
      />
      <circle cx="8" cy="17" fill="#d8e2b1" r="1.5" />
    </svg>
  );
}

function TypingDots({ lang }: { lang: Lang }) {
  return (
    <span
      aria-label={lang === 'es' ? 'El asistente está escribiendo' : 'Assistant is typing'}
      className="chat-typing-dots"
    >
      <span aria-hidden="true" />
      <span aria-hidden="true" />
      <span aria-hidden="true" />
    </span>
  );
}

function ZoneFactCard({ zone, ui }: { zone: ZoneSummary; ui: (typeof UI)['en'] }) {
  const isSimulated = zone.source === 'admin';
  return (
    <div className={`chat-zone-card chat-zone-card--${zone.severity}`}>
      <div className="chat-zone-card__row">
        <span className="chat-zone-card__label">{ui.severity}</span>
        <span className={`chat-zone-card__value chat-zone-card__value--${zone.severity}`}>
          {ui.severityLabel(zone.severity).toUpperCase()}
        </span>
      </div>
      <div className="chat-zone-card__row">
        <span className="chat-zone-card__label">{ui.distance}</span>
        <span className="chat-zone-card__value">{fmtDist(zone.distanceM)}</span>
      </div>
      <div className="chat-zone-card__row">
        <span className="chat-zone-card__label">{ui.source}</span>
        <span
          className={`chat-zone-card__value${isSimulated ? ' chat-zone-card__value--sim' : ''}`}
        >
          {isSimulated ? ui.simulated : 'NASA FIRMS'}
        </span>
      </div>
      <div className="chat-zone-card__row">
        <span className="chat-zone-card__label">{ui.dataAge}</span>
        <span className="chat-zone-card__value">
          {zone.ageHours < 1 ? ui.fresh : `${zone.ageHours.toFixed(1)}h`}
        </span>
      </div>
    </div>
  );
}

function ContextBlock({ context, ui }: { context: ChatContext; ui: (typeof UI)['en'] }) {
  const { nearbyZones, emergencyEscalation, coverageNote, dataFreshnessNote } = context;
  return (
    <div className="chat-context-block">
      {emergencyEscalation && (
        <div className="chat-escalation-banner" role="alert">
          <span aria-hidden="true">⚠</span>
          <span>{ui.escalation}</span>
        </div>
      )}
      {nearbyZones.length > 0 && (
        <div className="chat-context-block__zones">
          <div className="chat-context-block__label">{ui.verifiedZones(nearbyZones.length)}</div>
          {nearbyZones.slice(0, 3).map((zone) => (
            <ZoneFactCard key={zone.id} ui={ui} zone={zone} />
          ))}
          {nearbyZones.length > 3 && (
            <div className="chat-context-block__more">{ui.moreZones(nearbyZones.length - 3)}</div>
          )}
        </div>
      )}
      {(coverageNote ?? dataFreshnessNote) && (
        <div className="chat-context-block__notes">
          {coverageNote && (
            <p className="chat-coverage-note">
              {ui.coveragePrefix}
              {coverageNote}
            </p>
          )}
          {dataFreshnessNote && (
            <p className="chat-freshness-note">
              {ui.freshnessPrefix}
              {dataFreshnessNote}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

// ── Main Component ────────────────────────────────────────────────────────────

export function ChatPanel({ riskTier, residentId, lang, onLangChange, chatbot }: ChatPanelProps) {
  const { messages, isLoading, error, sendMessage, resetConversation } = chatbot;
  const [input, setInput] = useState('');
  const chatBodyRef = useRef<HTMLDivElement>(null);
  const ui = UI[lang];

  useEffect(() => {
    const el = chatBodyRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }, [messages]);

  const handleLangToggle = useCallback(() => {
    onLangChange(lang === 'en' ? 'es' : 'en');
    resetConversation();
  }, [lang, onLangChange, resetConversation]);

  const handleSend = useCallback(
    async (text?: string) => {
      const msg = (text ?? input).trim();
      if (!msg || isLoading) return;
      setInput('');
      await sendMessage(msg);
    },
    [input, isLoading, sendMessage],
  );

  return (
    <section
      aria-label={ui.panelLabel}
      className={[
        'resident-assistant',
        riskTier === 'evacuate' ? 'resident-assistant--urgent' : '',
        riskTier === 'advisory' ? 'resident-assistant--advisory' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      role="region"
    >
      <div className="resident-assistant__header">
        <div className="resident-assistant__identity">
          <GraniteIcon size={18} />
          <div className="chat-window__title-group">
            <span className="chat-window__title">{ui.title}</span>
            <span className="chat-window__subtitle">{ui.subtitle}</span>
          </div>
        </div>
        <div className="chat-window__header-actions">
          <button
            aria-label={ui.switchLang}
            className="chat-lang-toggle"
            onClick={handleLangToggle}
            type="button"
          >
            {lang === 'es' ? 'EN' : 'ES'}
          </button>
          <button
            aria-label={ui.newConv}
            className="chat-window__icon-btn"
            onClick={resetConversation}
            title={ui.newConv}
            type="button"
          >
            ↺
          </button>
        </div>
      </div>

      <div className="resident-assistant__notice" role="note">
        {ui.emsNotice}
      </div>

      <div
        aria-label={ui.convLabel}
        aria-live="polite"
        className="chat-window__messages resident-assistant__messages"
        ref={chatBodyRef}
      >
        {messages.length === 0 && (
          <div className="chat-window__empty">
            <p>{ui.emptyState}</p>
            {residentId && <p className="chat-window__session-hint">{ui.sessionHint}</p>}
          </div>
        )}

        {messages.map((msg) => {
          if (msg.isTyping) {
            return (
              <div className="chat-bubble chat-bubble--assistant" key={msg.id}>
                <div className="chat-bubble__meta">
                  <span className="chat-bubble__sender">{ui.desk}</span>
                  <span className="chat-bubble__time">{msg.time}</span>
                </div>
                <div className="chat-bubble__body">
                  <TypingDots lang={lang} />
                </div>
              </div>
            );
          }

          return (
            <div
              className={`chat-bubble chat-bubble--${msg.role === 'user' ? 'user' : 'assistant'}`}
              key={msg.id}
            >
              <div className="chat-bubble__meta">
                <span className="chat-bubble__sender">
                  {msg.role === 'user' ? ui.you : ui.desk}
                </span>
                <span className="chat-bubble__time">{msg.time}</span>
              </div>

              {msg.role === 'assistant' && msg.context && (
                <ContextBlock context={msg.context} ui={ui} />
              )}

              <div className="chat-bubble__body">
                <p>{msg.text}</p>
              </div>

              {msg.role === 'assistant' && msg.suggestedActions && msg.suggestedActions.length > 0 && (
                <div className="chat-suggested-actions">
                  {msg.suggestedActions.map((action) => (
                    <button
                      className={`chat-action-pill${action.type === 'offer_transport' ? ' chat-action-pill--transport' : ''}`}
                      key={action.type}
                      onClick={() => void sendMessage(action.label)}
                      type="button"
                    >
                      {action.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {error && <div className="chat-error-bar" role="alert">{error}</div>}

      {messages.length === 0 && (
        <div aria-label={ui.quickLabel} className="chat-quick-actions">
          {QUICK_ACTIONS[lang].map((label) => (
            <button
              className="chat-quick-action-btn"
              disabled={isLoading}
              key={label}
              onClick={() => void handleSend(label)}
              type="button"
            >
              {label}
            </button>
          ))}
        </div>
      )}

      <form
        className="chat-window__compose"
        onSubmit={(event) => {
          event.preventDefault();
          void handleSend();
        }}
      >
        <input
          aria-label={ui.inputPlaceholder}
          autoComplete="off"
          disabled={isLoading}
          maxLength={500}
          onChange={(event) => setInput(event.target.value)}
          placeholder={ui.inputPlaceholder}
          type="text"
          value={input}
        />
        <button aria-label={ui.sendBtn} disabled={!input.trim() || isLoading} type="submit">
          {isLoading ? ui.sendingBtn : ui.sendBtn}
        </button>
      </form>

      <div className="chat-window__disclaimer">{ui.disclaimer}</div>
    </section>
  );
}
