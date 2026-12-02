import { useState, useRef, useEffect, useCallback } from 'react';
import AddressSearch from './AddressSearch';
import {
  type Lang,
  type ZoneSummary,
  type ChatContext,
  type UseChatbotResult,
} from '../hooks/useChatbot';

// ── Types ─────────────────────────────────────────────────────────────────────

export type ChatPanelProps = {
  /** Current map coordinates — null if no location selected yet. */
  lat: number | null;
  lng: number | null;
  /** Current risk tier — null if no nearby incident or no location. */
  riskTier: 'evacuate' | 'advisory' | null;
  /** Name/label of the nearest incident (for the location card). */
  nearestIncidentName?: string | undefined;
  /** Distance in metres to the nearest incident. */
  nearestIncidentDistanceM?: number | undefined;
  /** Resident profile id — forwarded to future transport endpoint. */
  residentId?: string | null | undefined;
  /** Whether the panel is currently open. */
  isOpen: boolean;
  onOpen: () => void;
  onClose: () => void;
  /**
   * Called when the user selects an address inside the chat panel.
   * The parent should update `lat`/`lng` props after this.
   */
  onLocationSelect: (lat: number, lng: number, label: string) => void;
  /** Language state — controlled externally so launcher and window share it. */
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
    openBtn: string;
    panelLabel: string;
    title: string;
    subtitle: string;
    switchLang: string;
    newConv: string;
    closePanel: string;
    nearestZone: string;
    emsNotice: string;
    noLocTitle: string;
    noLocBody: string;
    noLocSearch: string;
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
    openBtn: 'Ask AI Assistant',
    panelLabel: 'AI Disaster Assistant panel',
    title: 'AI Disaster Assistant',
    subtitle: 'IBM Granite 3.3',
    switchLang: 'Switch to Spanish (ES)',
    newConv: 'New conversation',
    closePanel: 'Close assistant',
    nearestZone: 'NEAREST ZONE',
    emsNotice: 'In an emergency, call 911. This assistant does not replace emergency services.',
    noLocTitle: 'No location selected',
    noLocBody:
      'Search for an address to get location-specific disaster information. You can also ask general preparedness questions without a location.',
    noLocSearch: 'SEARCH FOR A LOCATION',
    convLabel: 'Conversation',
    emptyState:
      'Ask about nearby incidents, evacuation, transportation, or general disaster preparedness.',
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
    openBtn: 'Asistente IA',
    panelLabel: 'Panel del asistente de desastres',
    title: 'Asistente de Desastres',
    subtitle: 'IBM Granite 3.3',
    switchLang: 'Switch to English (EN)',
    newConv: 'Nueva conversación',
    closePanel: 'Cerrar asistente',
    nearestZone: 'ZONA MÁS CERCANA',
    emsNotice:
      'En emergencia, llame al 911. Este asistente no reemplaza los servicios de emergencia.',
    noLocTitle: 'Sin ubicación',
    noLocBody:
      'Busca una dirección para obtener información local sobre desastres. También puedes hacer preguntas generales sin ubicación.',
    noLocSearch: 'BUSCAR UBICACIÓN',
    convLabel: 'Conversación',
    emptyState:
      'Pregunta sobre incidentes cercanos, evacuación, transporte o preparación ante desastres.',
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
      <rect fill="#0f62fe" height="24" rx="4" width="24" />
      <path
        d="M6 8h7a3 3 0 0 1 0 6H9v2h4a5 5 0 0 0 0-10H6v2zM9 10h4a1 1 0 0 1 0 2H9v-2z"
        fill="white"
      />
      <circle cx="8" cy="17" fill="#a8c0ff" r="1.5" />
    </svg>
  );
}

function ChatIcon({ size = 18 }: { size?: number }) {
  return (
    <svg
      aria-hidden="true"
      fill="none"
      height={size}
      viewBox="0 0 24 24"
      width={size}
      xmlns="http://www.w3.org/2000/svg"
    >
      <path
        d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="2"
      />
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

export function ChatPanel({
  lat,
  lng,
  riskTier,
  nearestIncidentName,
  nearestIncidentDistanceM,
  residentId,
  isOpen,
  onOpen,
  onClose,
  onLocationSelect,
  lang,
  onLangChange,
  chatbot,
}: ChatPanelProps) {
  const { messages, isLoading, error, sendMessage, resetConversation } = chatbot;

  const [input, setInput] = useState('');
  const chatBodyRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const launcherRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const ui = UI[lang];
  const hasLocation = lat !== null && lng !== null;

  // ── Auto-scroll on new messages ──────────────────────────────────────────────
  useEffect(() => {
    const el = chatBodyRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }, [messages]);

  // ── Focus input when panel opens ─────────────────────────────────────────────
  useEffect(() => {
    if (!isOpen) return;
    // Slight delay so the CSS animation doesn't fight focus
    const id = setTimeout(() => inputRef.current?.focus(), 80);
    return () => clearTimeout(id);
  }, [isOpen]);

  // ── Escape key closes panel and returns focus to launcher ────────────────────
  useEffect(() => {
    if (!isOpen) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
        // Restore focus to launcher after close animation
        setTimeout(() => launcherRef.current?.focus(), 50);
      }
    };
    document.addEventListener('keydown', handleKey);
    return () => document.removeEventListener('keydown', handleKey);
  }, [isOpen, onClose]);

  // ── Lang toggle resets conversation ──────────────────────────────────────────
  const handleLangToggle = useCallback(() => {
    onLangChange(lang === 'en' ? 'es' : 'en');
    resetConversation();
  }, [lang, onLangChange, resetConversation]);

  // ── Send helpers ─────────────────────────────────────────────────────────────
  const handleSend = useCallback(
    async (text?: string) => {
      const msg = (text ?? input).trim();
      if (!msg || isLoading) return;
      setInput('');
      await sendMessage(msg);
    },
    [input, isLoading, sendMessage],
  );

  const handleQuickAction = useCallback(
    (label: string) => {
      void handleSend(label);
    },
    [handleSend],
  );

  const quickActions = QUICK_ACTIONS[lang];

  // ── Render ────────────────────────────────────────────────────────────────────
  return (
    <>
      {/* ── Floating launcher ───────────────────────────────────────────────── */}
      <button
        ref={launcherRef}
        aria-expanded={isOpen}
        aria-haspopup="dialog"
        aria-label={ui.openBtn}
        className={[
          'chat-launcher',
          riskTier === 'evacuate' ? 'chat-launcher--urgent' : '',
          riskTier === 'advisory' ? 'chat-launcher--advisory' : '',
          isOpen ? 'chat-launcher--open' : '',
        ]
          .filter(Boolean)
          .join(' ')}
        onClick={() => (isOpen ? onClose() : onOpen())}
        type="button"
      >
        <GraniteIcon size={18} />
        <span className="chat-launcher__label">{ui.openBtn}</span>
        {riskTier && !isOpen && (
          <span
            aria-label={riskTier === 'evacuate' ? 'Urgent alert' : 'Advisory alert'}
            className="chat-launcher__badge"
          >
            {riskTier === 'evacuate' ? '!' : '·'}
          </span>
        )}
      </button>

      {/* ── Chat window ─────────────────────────────────────────────────────── */}
      {isOpen && (
        <div
          ref={panelRef}
          aria-label={ui.panelLabel}
          aria-modal="true"
          className={[
            'chat-window',
            riskTier === 'evacuate' ? 'chat-window--urgent' : '',
            riskTier === 'advisory' ? 'chat-window--advisory' : '',
          ]
            .filter(Boolean)
            .join(' ')}
          role="dialog"
        >
          {/* Header */}
          <div className="chat-window__header">
            <div className="chat-window__header-left">
              <GraniteIcon size={20} />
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
              <button
                aria-label={ui.closePanel}
                className="chat-window__icon-btn"
                onClick={onClose}
                type="button"
              >
                ✕
              </button>
            </div>
          </div>

          {/* Emergency-services notice — always shown, independent of AI */}
          <div className="chat-ems-notice" role="status">
            {ui.emsNotice}
          </div>

          {/* Location card — shown when incident info is available */}
          {hasLocation && nearestIncidentName && nearestIncidentDistanceM !== undefined && (
            <div
              className={[
                'chat-location-card',
                riskTier === 'evacuate' ? 'chat-location-card--urgent' : '',
                riskTier === 'advisory' ? 'chat-location-card--advisory' : '',
              ]
                .filter(Boolean)
                .join(' ')}
            >
              <span className="chat-location-card__label">{ui.nearestZone}</span>
              <span className="chat-location-card__name">{nearestIncidentName}</span>
              <span className="chat-location-card__distance">
                {fmtDist(nearestIncidentDistanceM)}
              </span>
            </div>
          )}

          {/* No-location state — inline address search */}
          {!hasLocation && (
            <div className="chat-no-location">
              <ChatIcon size={24} />
              <strong className="chat-no-location__title">{ui.noLocTitle}</strong>
              <p className="chat-no-location__body">{ui.noLocBody}</p>
              <div className="chat-no-location__search">
                <AddressSearch
                  id="chat-panel-address-search"
                  label={ui.noLocSearch}
                  onSelect={({ lat: selLat, lng: selLng, label }) => {
                    onLocationSelect(selLat, selLng, label);
                  }}
                />
              </div>
            </div>
          )}

          {/* Message list — shown with or without location */}
          <div
            aria-label={ui.convLabel}
            aria-live="polite"
            className="chat-window__messages"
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

                  {msg.role === 'assistant' &&
                    msg.suggestedActions &&
                    msg.suggestedActions.length > 0 && (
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

          {/* Error banner */}
          {error && (
            <div className="chat-error-bar" role="alert">
              {error}
            </div>
          )}

          {/* Quick-action grid — shown when conversation is empty */}
          {messages.length === 0 && (
            <div aria-label={ui.quickLabel} className="chat-quick-actions">
              {quickActions.map((label) => (
                <button
                  className="chat-quick-action-btn"
                  disabled={isLoading || !hasLocation}
                  key={label}
                  onClick={() => handleQuickAction(label)}
                  type="button"
                >
                  {label}
                </button>
              ))}
            </div>
          )}

          {/* Compose */}
          <form
            className="chat-window__compose"
            onSubmit={(e) => {
              e.preventDefault();
              void handleSend();
            }}
          >
            <input
              ref={inputRef}
              aria-label={ui.inputPlaceholder}
              autoComplete="off"
              disabled={isLoading}
              maxLength={500}
              onChange={(e) => setInput(e.target.value)}
              placeholder={ui.inputPlaceholder}
              type="text"
              value={input}
            />
            <button aria-label={ui.sendBtn} disabled={!input.trim() || isLoading} type="submit">
              {isLoading ? ui.sendingBtn : ui.sendBtn}
            </button>
          </form>

          {/* Coverage disclaimer */}
          <div className="chat-window__disclaimer">{ui.disclaimer}</div>
        </div>
      )}
    </>
  );
}

// ── Homepage Assistance Card ──────────────────────────────────────────────────

export type AssistanceCardProps = {
  onOpenChat: () => void;
  lang: Lang;
};

export function AssistanceCard({ onOpenChat, lang }: AssistanceCardProps) {
  const isEs = lang === 'es';
  return (
    <div
      className="chat-assistance-card"
      aria-label={isEs ? 'Necesita asistencia' : 'Need Assistance?'}
    >
      <div className="chat-assistance-card__icon">
        <GraniteIcon size={24} />
      </div>
      <div className="chat-assistance-card__body">
        <strong className="chat-assistance-card__title">
          {isEs ? '¿Necesita asistencia?' : 'Need Assistance?'}
        </strong>
        <p className="chat-assistance-card__desc">
          {isEs
            ? 'Hable con nuestro asistente de IA sobre incidentes cercanos, evacuación y recursos de seguridad.'
            : 'Chat with our AI assistant about nearby incidents, evacuation routes, and safety resources.'}
        </p>
      </div>
      <button className="chat-assistance-card__btn" onClick={onOpenChat} type="button">
        <ChatIcon size={16} />
        {isEs ? 'Chatear con Asistente IA' : 'Chat with AI Assistant'}
      </button>
    </div>
  );
}
