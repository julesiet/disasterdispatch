import { useState, useCallback, useEffect, useRef } from 'react';

// ── Types mirrored from the backend response ──────────────────────────────────

export type ZoneSummary = {
  id: string;
  severity: 'approaching' | 'imminent';
  source: 'firms' | 'admin';
  sourceLabel: string;
  distanceM: number;
  ageHours: number;
};

export type SuggestedAction = {
  type: 'offer_transport' | 'check_official_sources';
  label: string;
};

export type ChatContext = {
  nearbyZones: ZoneSummary[];
  emergencyEscalation: boolean;
  coverageNote: string | null;
  dataFreshnessNote: string | null;
};

export type ChatApiResponse = {
  reply: string;
  context: ChatContext;
  suggestedActions: SuggestedAction[];
};

export type ChatHistoryEntry = {
  role: 'user' | 'assistant';
  content: string;
};

export type ChatMessage = {
  id: number;
  role: 'user' | 'assistant' | 'system';
  text: string;
  time: string;
  context?: ChatContext;
  suggestedActions?: SuggestedAction[];
  isTyping?: boolean;
};

export type Lang = 'en' | 'es';

// ── Constants ─────────────────────────────────────────────────────────────────

/** Maximum history turns sent to the backend */
const MAX_HISTORY_TURNS = 10;

/** Maximum messages kept in the UI (bounded display) */
const MAX_UI_MESSAGES = 60;

function nowLabel(): string {
  return new Date().toLocaleTimeString('en-US', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function buildHistory(messages: ChatMessage[]): ChatHistoryEntry[] {
  return messages
    .filter((m) => m.role === 'user' || m.role === 'assistant')
    .slice(-MAX_HISTORY_TURNS * 2)
    .map((m) => ({ role: m.role as 'user' | 'assistant', content: m.text }));
}

function appendBounded(list: ChatMessage[], msg: ChatMessage): ChatMessage[] {
  const updated = [...list, msg];
  return updated.length > MAX_UI_MESSAGES ? updated.slice(-MAX_UI_MESSAGES) : updated;
}

// ── Hook ──────────────────────────────────────────────────────────────────────

export type UseChatbotOptions = {
  /** Current map coordinates. null = no location selected yet. */
  lat: number | null;
  lng: number | null;
  lang: Lang;
  /** Stable storage scope for a resident's conversation. */
  storageKey: string;
};

export type UseChatbotResult = {
  messages: ChatMessage[];
  isLoading: boolean;
  error: string | null;
  /**
   * Send a message. If lat/lng are null the hook sets an error and does not
   * call the backend — the caller may choose to show a location prompt instead.
   */
  sendMessage: (text: string, options?: { visibleUserMessage?: string }) => Promise<void>;
  appendLocalExchange: (userText: string, assistantText: string) => void;
  appendLocalAssistantMessage: (text: string) => void;
  resetConversation: () => void;
  lastContext: ChatContext | null;
  /** Whether the hook is currently waiting for a response */
  canSend: boolean;
};

type PersistedConversation = {
  messages: ChatMessage[];
  lastContext: ChatContext | null;
};

function readPersistedConversation(storageKey: string): PersistedConversation {
  try {
    const stored = window.sessionStorage.getItem(storageKey);
    if (!stored) return { messages: [], lastContext: null };
    const value = JSON.parse(stored) as { messages?: unknown; lastContext?: unknown };
    const messages = Array.isArray(value.messages)
      ? value.messages.filter((message): message is ChatMessage => {
          if (!message || typeof message !== 'object') return false;
          const item = message as Partial<ChatMessage>;
          return typeof item.id === 'number' &&
            (item.role === 'user' || item.role === 'assistant' || item.role === 'system') &&
            typeof item.text === 'string' && typeof item.time === 'string' && !item.isTyping;
        }).slice(-MAX_UI_MESSAGES)
      : [];
    const lastContext = value.lastContext && typeof value.lastContext === 'object'
      ? value.lastContext as ChatContext
      : null;
    return { messages, lastContext };
  } catch {
    return { messages: [], lastContext: null };
  }
}

export function useChatbot({ lat, lng, lang, storageKey }: UseChatbotOptions): UseChatbotResult {
  const [messages, setMessages] = useState<ChatMessage[]>(() => readPersistedConversation(storageKey).messages);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastContext, setLastContext] = useState<ChatContext | null>(
    () => readPersistedConversation(storageKey).lastContext,
  );
  const [activeStorageKey, setActiveStorageKey] = useState(storageKey);

  // Guard against stale responses when location changes mid-request
  const requestIdRef = useRef(0);

  useEffect(() => {
    if (activeStorageKey === storageKey) return;
    requestIdRef.current += 1;
    const saved = readPersistedConversation(storageKey);
    setMessages(saved.messages);
    setLastContext(saved.lastContext);
    setIsLoading(false);
    setError(null);
    setActiveStorageKey(storageKey);
  }, [activeStorageKey, storageKey]);

  useEffect(() => {
    if (activeStorageKey !== storageKey) return;
    try {
      window.sessionStorage.setItem(storageKey, JSON.stringify({
        messages: messages.filter((message) => !message.isTyping),
        lastContext,
      } satisfies PersistedConversation));
    } catch {
      // Keep the in-memory conversation available if session storage is unavailable.
    }
  }, [activeStorageKey, lastContext, messages, storageKey]);

  const sendMessage = useCallback(
    async (text: string, options?: { visibleUserMessage?: string }) => {
      const trimmed = text.trim().slice(0, 500);
      if (!trimmed || isLoading) return;

      // No location — set error, do not call backend
      if (lat === null || lng === null) {
        setError(
          lang === 'es'
            ? 'Selecciona una ubicación para consultar incidentes cercanos.'
            : 'Select a location to query nearby incidents.',
        );
        return;
      }

      setError(null);

      // Snapshot history before state mutations
      const historySnapshot = buildHistory(messages);

      // Let the UI show a short action label when the backend needs a longer
      // internal prompt (for example, an opening incident briefing).
      const userMsg: ChatMessage = {
        id: Date.now(),
        role: 'user',
        text: options?.visibleUserMessage?.trim() || trimmed,
        time: nowLabel(),
      };
      const typingId = Date.now() + 1;

      setMessages((prev) => {
        const withUser = appendBounded(prev, userMsg);
        return appendBounded(withUser, {
          id: typingId,
          role: 'assistant',
          text: '',
          time: nowLabel(),
          isTyping: true,
        });
      });

      setIsLoading(true);
      const myRequestId = ++requestIdRef.current;

      try {
        const response = await fetch('/api/v1/chat', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ lat, lng, message: trimmed, history: historySnapshot, lang }),
        });

        // Drop stale responses (location changed while in flight)
        if (myRequestId !== requestIdRef.current) return;

        if (!response.ok) {
          const data = (await response.json().catch(() => ({}))) as { error?: string };
          throw new Error(data.error ?? `Server error ${response.status}`);
        }

        const data = (await response.json()) as ChatApiResponse;
        setLastContext(data.context);

        const assistantMsg: ChatMessage = {
          id: Date.now() + 2,
          role: 'assistant',
          text: data.reply,
          time: nowLabel(),
          context: data.context,
          suggestedActions: data.suggestedActions,
        };

        setMessages((prev) => {
          const withoutTyping = prev.filter((m) => m.id !== typingId);
          return appendBounded(withoutTyping, assistantMsg);
        });
      } catch (err) {
        if (myRequestId !== requestIdRef.current) return;
        setMessages((prev) => prev.filter((m) => m.id !== typingId));
        setError(
          err instanceof Error
            ? err.message
            : lang === 'es'
              ? 'Error de red. Intenta de nuevo.'
              : 'Network error. Please try again.',
        );
      } finally {
        if (myRequestId === requestIdRef.current) setIsLoading(false);
      }
    },
    [lat, lng, lang, isLoading, messages],
  );

  const appendLocalExchange = useCallback((userText: string, assistantText: string) => {
    const time = nowLabel();
    setMessages((prev) => {
      const id = Math.max(Date.now(), ...prev.map((message) => message.id)) + 1;
      const withUser = appendBounded(prev, {
        id,
        role: 'user',
        text: userText,
        time,
      });
      return appendBounded(withUser, {
        id: id + 1,
        role: 'assistant',
        text: assistantText,
        time,
      });
    });
    setError(null);
  }, []);

  const appendLocalAssistantMessage = useCallback((text: string) => {
    setMessages((prev) => {
      const id = Math.max(Date.now(), ...prev.map((message) => message.id)) + 1;
      return appendBounded(prev, {
        id,
        role: 'assistant',
        text,
        time: nowLabel(),
      });
    });
  }, []);

  const resetConversation = useCallback(() => {
    requestIdRef.current += 1;
    setMessages([]);
    setError(null);
    setLastContext(null);
    setIsLoading(false);
  }, []);

  return {
    messages,
    isLoading,
    error,
    sendMessage,
    appendLocalExchange,
    appendLocalAssistantMessage,
    resetConversation,
    lastContext,
    canSend: !isLoading,
  };
}
