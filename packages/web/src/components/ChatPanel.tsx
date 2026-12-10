import { useState, useRef, useEffect, useCallback } from 'react';
import { type Lang, type UseChatbotResult } from '../hooks/useChatbot';

// ── Types ─────────────────────────────────────────────────────────────────────

export type ChatPanelProps = {
  /** This panel only renders while a location is near an active incident. */
  riskTier: 'evacuate' | 'advisory' | null;
  incidentName: string;
  incidentDistanceM: number;
  incidentSeverity: string;
  incidentSource: string;
  briefingAcknowledged: boolean;
  onAcknowledgeBriefing: () => void;
  onStartOver: () => void;
  /** Creates a local mock request with the resident's pickup notes. */
  onRequestTransport: (notes: string) => Promise<string>;
  /** Resident profile id used by the mock transport request. */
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
    briefingEyebrow: string;
    urgentBriefingTitle: string;
    advisoryBriefingTitle: string;
    incidentLabel: string;
    distanceLabel: string;
    statusLabel: string;
    sourceLabel: string;
    urgentGuidance: string;
    advisoryGuidance: string;
    briefingNote: string;
    acknowledge: string;
    switchLang: string;
    newConv: string;
    convLabel: string;
    emptyState: string;
    sessionHint: string;
    you: string;
    desk: string;
    inputPlaceholder: string;
    sendBtn: string;
    sendingBtn: string;
    quickLabel: string;
    transportPeopleQuestion: string;
    transportMobilityQuestion: string;
    transportConditionsQuestion: string;
    invalidPeopleCount: string;
    transportInputPlaceholder: string;
    transportSending: string;
    transportAccountRequired: string;
  }
> = {
  en: {
    panelLabel: 'Nearby incident AI assistant',
    title: 'AI Safety Assistant',
    subtitle: 'NEARBY INCIDENT GUIDANCE',
    briefingEyebrow: 'SITUATION BRIEFING',
    urgentBriefingTitle: 'An active incident is very close to your location.',
    advisoryBriefingTitle: 'An active incident is near your location.',
    incidentLabel: 'INCIDENT',
    distanceLabel: 'DISTANCE FROM YOU',
    statusLabel: 'REPORTED STATUS',
    sourceLabel: 'SOURCE',
    urgentGuidance:
      'Move away from the hazard if you can do so safely. Follow instructions from local authorities.',
    advisoryGuidance: 'Stay alert and be ready to follow local guidance if conditions change.',
    briefingNote:
      'Incident reports may be incomplete or change quickly. This is a proximity estimate, not an official evacuation order. Follow local authorities; call 911 if you are in immediate danger.',
    acknowledge: 'I understand',
    switchLang: 'Switch to Spanish (ES)',
    newConv: 'New conversation',
    convLabel: 'Conversation',
    emptyState:
      'I can help explain this nearby incident and suggest practical next steps. What would you like to know?',
    sessionHint: 'Resident session active.',
    you: 'YOU',
    desk: 'AI ASSISTANT',
    inputPlaceholder: 'Ask the AI Assistant…',
    sendBtn: 'SEND',
    sendingBtn: '…',
    quickLabel: 'Quick actions',
    transportPeopleQuestion: 'How many people do you need escorted? Include yourself; enter a whole number.',
    transportMobilityQuestion: 'Does anyone need mobility or accessibility assistance getting to or into the vehicle? Briefly describe what would help, or say “none.”',
    transportConditionsQuestion: 'Are there children, pets, access hazards, or a safer nearby pickup point the driver should know about? Share what is relevant, or say “none.”',
    invalidPeopleCount: 'Please enter a whole number greater than zero so the driver knows how many people to expect.',
    transportInputPlaceholder: 'Your transport details…',
    transportSending: 'SENDING…',
    transportAccountRequired: 'Please sign in or register before requesting mock transport so the request can be linked to you.',
  },
  es: {
    panelLabel: 'Asistente de IA para incidentes cercanos',
    title: 'Asistente de seguridad IA',
    subtitle: 'ORIENTACIÓN SOBRE EL INCIDENTE CERCANO',
    briefingEyebrow: 'RESUMEN DE LA SITUACIÓN',
    urgentBriefingTitle: 'Hay un incidente activo muy cerca de tu ubicación.',
    advisoryBriefingTitle: 'Hay un incidente activo cerca de tu ubicación.',
    incidentLabel: 'INCIDENTE',
    distanceLabel: 'DISTANCIA DESDE TU UBICACIÓN',
    statusLabel: 'ESTADO REPORTADO',
    sourceLabel: 'FUENTE',
    urgentGuidance:
      'Aléjate del peligro si puedes hacerlo con seguridad. Sigue las instrucciones de las autoridades locales.',
    advisoryGuidance:
      'Mantente alerta y prepárate para seguir las indicaciones locales si las condiciones cambian.',
    briefingNote:
      'Los reportes pueden estar incompletos o cambiar rápidamente. Esta es una estimación de proximidad, no una orden oficial de evacuación. Sigue a las autoridades locales; llama al 911 si estás en peligro inmediato.',
    acknowledge: 'Entiendo',
    switchLang: 'Switch to English (EN)',
    newConv: 'Nueva conversación',
    convLabel: 'Conversación',
    emptyState:
      'Puedo explicar este incidente cercano y sugerir pasos prácticos. ¿Qué te gustaría saber?',
    sessionHint: 'Sesión de residente activa.',
    you: 'TÚ',
    desk: 'ASISTENTE IA',
    inputPlaceholder: 'Pregunta al asistente…',
    sendBtn: 'ENVIAR',
    sendingBtn: '…',
    quickLabel: 'Acciones rápidas',
    transportPeopleQuestion: '¿Cuántas personas necesitan acompañamiento? Inclúyete; escribe un número entero.',
    transportMobilityQuestion: '¿Alguien necesita ayuda de movilidad o accesibilidad para llegar al vehículo o subir? Describe brevemente qué ayudaría, o escribe «ninguna».',
    transportConditionsQuestion: '¿Hay niños, mascotas, peligros de acceso o un punto de recogida cercano más seguro que el conductor deba conocer? Comparte lo pertinente o escribe «ninguno».',
    invalidPeopleCount: 'Escribe un número entero mayor que cero para que el conductor sepa cuántas personas esperar.',
    transportInputPlaceholder: 'Detalles del transporte…',
    transportSending: 'ENVIANDO…',
    transportAccountRequired: 'Inicia sesión o regístrate antes de solicitar transporte de prueba para vincular la solicitud contigo.',
  },
};

// ── Helpers ───────────────────────────────────────────────────────────────────

function fmtDist(m: number): string {
  return m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`;
}

function AssistantMessage({ text }: { text: string }) {
  const parts = text.split(/(\*\*[\s\S]+?\*\*)/g);
  return (
    <p>
      {parts.map((part, index) => {
        const bold = /^\*\*([\s\S]+)\*\*$/.exec(part);
        return bold ? <strong key={index}>{bold[1]}</strong> : part;
      })}
    </p>
  );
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

// ── Main Component ────────────────────────────────────────────────────────────

export function ChatPanel({
  riskTier,
  incidentName,
  incidentDistanceM,
  incidentSeverity,
  incidentSource,
  briefingAcknowledged,
  onAcknowledgeBriefing,
  onStartOver,
  onRequestTransport,
  residentId,
  lang,
  onLangChange,
  chatbot,
}: ChatPanelProps) {
  const { messages, isLoading, error, sendMessage, appendLocalExchange } = chatbot;
  const [input, setInput] = useState('');
  const [transportSubmitting, setTransportSubmitting] = useState(false);
  const [transportCompleted, setTransportCompleted] = useState(false);
  const [transportError, setTransportError] = useState('');
  const [transportIntakeStep, setTransportIntakeStep] = useState<0 | 1 | 2 | 3>(0);
  const [transportAnswers, setTransportAnswers] = useState({ peopleCount: '', mobilityNeeds: '' });
  const chatBodyRef = useRef<HTMLDivElement>(null);
  const ui = UI[lang];

  useEffect(() => {
    const el = chatBodyRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }, [messages]);

  const handleLangToggle = useCallback(() => {
    onLangChange(lang === 'en' ? 'es' : 'en');
  }, [lang, onLangChange]);

  const handleSend = useCallback(
    async (text?: string, visibleUserMessage?: string) => {
      const msg = (text ?? input).trim();
      if (!msg || isLoading || transportSubmitting) return;

      if (transportIntakeStep === 1) {
        if (!/^\d+$/.test(msg) || !Number.isSafeInteger(Number(msg)) || Number(msg) < 1) {
          setInput('');
          appendLocalExchange(msg, ui.invalidPeopleCount);
          return;
        }
        setTransportAnswers((answers) => ({ ...answers, peopleCount: String(Number(msg)) }));
        setTransportIntakeStep(2);
        setInput('');
        appendLocalExchange(msg, ui.transportMobilityQuestion);
        return;
      }

      if (transportIntakeStep === 2) {
        setTransportAnswers((answers) => ({ ...answers, mobilityNeeds: msg }));
        setTransportIntakeStep(3);
        setInput('');
        appendLocalExchange(msg, ui.transportConditionsQuestion);
        return;
      }

      if (transportIntakeStep === 3) {
        const notes = [
          `People to escort: ${transportAnswers.peopleCount}`,
          `Mobility / accessibility assistance: ${transportAnswers.mobilityNeeds}`,
          `Pickup considerations: ${msg}`,
        ].join('\n');
        setTransportSubmitting(true);
        setTransportError('');
        try {
          const reply = await onRequestTransport(notes);
          appendLocalExchange(msg, reply);
          setInput('');
          setTransportIntakeStep(0);
          setTransportCompleted(true);
        } catch (caught) {
          setTransportError(
            caught instanceof Error ? caught.message : 'Could not submit the mock transport request.',
          );
        } finally {
          setTransportSubmitting(false);
        }
        return;
      }

      setInput('');
      await sendMessage(msg, visibleUserMessage ? { visibleUserMessage } : undefined);
    },
    [
      appendLocalExchange,
      input,
      isLoading,
      onRequestTransport,
      sendMessage,
      transportAnswers,
      transportIntakeStep,
      transportSubmitting,
      ui,
    ],
  );

  const handleSuggestedAction = useCallback(
    async (type: 'offer_transport' | 'check_official_sources', label: string) => {
      if (type !== 'offer_transport') {
        await sendMessage(label);
        return;
      }
      if (transportSubmitting || transportCompleted || transportIntakeStep !== 0) return;

      if (!residentId) {
        appendLocalExchange(label, ui.transportAccountRequired);
        return;
      }

      setTransportError('');
      setTransportAnswers({ peopleCount: '', mobilityNeeds: '' });
      setTransportIntakeStep(1);
      appendLocalExchange(label, ui.transportPeopleQuestion);
    },
    [appendLocalExchange, residentId, sendMessage, transportCompleted, transportIntakeStep, transportSubmitting, ui.transportAccountRequired, ui.transportPeopleQuestion],
  );

  return (
    <section
      aria-label={ui.panelLabel}
      className={[
        'resident-assistant',
        riskTier === 'evacuate' ? 'resident-assistant--urgent' : '',
        riskTier === 'advisory' ? 'resident-assistant--advisory' : '',
        briefingAcknowledged ? '' : 'resident-assistant--briefing',
      ]
        .filter(Boolean)
        .join(' ')}
      role="region"
    >
      {!briefingAcknowledged ? (
        <div className="resident-briefing" role="alert">
          <p className="resident-briefing__eyebrow">{ui.briefingEyebrow}</p>
          <h2>{riskTier === 'evacuate' ? ui.urgentBriefingTitle : ui.advisoryBriefingTitle}</h2>
          <dl className="resident-briefing__facts">
            <div>
              <dt>{ui.incidentLabel}</dt>
              <dd>{incidentName}</dd>
            </div>
            <div>
              <dt>{ui.distanceLabel}</dt>
              <dd>{fmtDist(incidentDistanceM)}</dd>
            </div>
            <div>
              <dt>{ui.statusLabel}</dt>
              <dd>{incidentSeverity.toUpperCase()}</dd>
            </div>
            <div>
              <dt>{ui.sourceLabel}</dt>
              <dd>
                {incidentSource === 'firms'
                  ? 'NASA FIRMS'
                  : lang === 'es'
                    ? 'REPORTE MANUAL / DE PRUEBA'
                    : 'MANUAL / TEST REPORT'}
              </dd>
            </div>
          </dl>
          <p className="resident-briefing__guidance">
            {riskTier === 'evacuate' ? ui.urgentGuidance : ui.advisoryGuidance}
          </p>
          <p className="resident-briefing__note">{ui.briefingNote}</p>
          <button
            className="resident-briefing__acknowledge"
            onClick={() => {
              onAcknowledgeBriefing();
              const openingPrompt =
                lang === 'es'
                  ? 'Inicia esta conversación con un resumen breve, tranquilo y factual para una persona que acaba de aceptar un aviso de proximidad a un incidente. Usa solo los datos verificados del incidente cercano. Explica qué se reportó, la distancia cuando esté disponible, aclara que un incidente reportado no confirma una orden de evacuación y ofrece un próximo paso seguro. Usa Markdown en negrita (**...**) solo para el hecho esencial confirmado y cualquier acción inmediata necesaria. Mantén las recomendaciones preventivas, estimaciones de distancia, incertidumbre y advertencias en texto normal. No afirmes que se solicitó o envió transporte.'
                  : 'Start this conversation with a brief, calm, factual situation update for someone who has just acknowledged an incident proximity notice. Use only the verified nearby incident data. Explain what is reported, give the distance when available, clarify that a reported incident is not itself an evacuation order, and offer one safe next step. Use Markdown bold (**...**) only for the essential confirmed fact and any immediate required action. Keep advisory guidance, distance estimates, uncertainty, and caveats in regular text. Do not claim that transport was requested or dispatched.';
              void handleSend(openingPrompt, ui.acknowledge);
            }}
            type="button"
          >
            {ui.acknowledge}
          </button>
        </div>
      ) : (
        <>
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
                disabled={transportSubmitting}
                onClick={() => {
                  setTransportCompleted(false);
                  setTransportError('');
                  setTransportIntakeStep(0);
                  setTransportAnswers({ peopleCount: '', mobilityNeeds: '' });
                  onStartOver();
                }}
                title={ui.newConv}
                type="button"
              >
                ↺
              </button>
            </div>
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

                  <div className="chat-bubble__body">
                    {msg.role === 'assistant' ? (
                      <AssistantMessage text={msg.text} />
                    ) : (
                      <p>{msg.text}</p>
                    )}
                  </div>

                  {msg.role === 'assistant' &&
                    msg.suggestedActions &&
                    msg.suggestedActions.length > 0 && (
                      <div className="chat-suggested-actions">
                        {msg.suggestedActions.map((action) => (
                          <button
                            className={`chat-action-pill${action.type === 'offer_transport' ? ' chat-action-pill--transport' : ''}`}
                            disabled={isLoading || transportSubmitting || (action.type === 'offer_transport' && (transportCompleted || transportIntakeStep > 0))}
                            key={action.type}
                            onClick={() => void handleSuggestedAction(action.type, action.label)}
                            type="button"
                          >
                            {action.type === 'offer_transport' && transportSubmitting
                              ? lang === 'es'
                                ? 'ENVIANDO…'
                                : 'SENDING…'
                              : action.label}
                          </button>
                        ))}
                      </div>
                    )}
                </div>
              );
            })}
          </div>

          {(error || transportError) && (
            <div className="chat-error-bar" role="alert">
              {transportError || error}
            </div>
          )}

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
              aria-label={transportIntakeStep > 0 ? ui.transportInputPlaceholder : ui.inputPlaceholder}
              autoComplete="off"
              disabled={isLoading || transportSubmitting}
              maxLength={500}
              onChange={(event) => setInput(event.target.value)}
              placeholder={transportIntakeStep > 0 ? ui.transportInputPlaceholder : ui.inputPlaceholder}
              type="text"
              value={input}
            />
            <button aria-label={ui.sendBtn} disabled={!input.trim() || isLoading || transportSubmitting} type="submit">
              {transportSubmitting ? ui.transportSending : isLoading ? ui.sendingBtn : ui.sendBtn}
            </button>
          </form>
        </>
      )}
    </section>
  );
}
