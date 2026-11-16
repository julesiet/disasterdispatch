import { createContext, useCallback, useContext, useState, type ReactNode } from 'react';

const STORAGE_KEY = 'disasterdispatch.residentView';

export type ResidentViewUser = {
  id: string;
  name: string;
  firstName: string;
  lastName: string;
  phone: string;
  lat: number;
  lng: number;
  created_at: string;
  location_label?: string | null;
};

export type ResidentViewSession = {
  resident: ResidentViewUser;
  returnTo: string;
  returnState: { adminView: 'residents' | 'drivers' | 'zones'; adminSearch: string };
};

type ResidentViewContextValue = {
  residentView: ResidentViewSession | null;
  startResidentView: (session: ResidentViewSession) => void;
  endResidentView: () => void;
};

const ResidentViewContext = createContext<ResidentViewContextValue | null>(null);

function readResidentView(): ResidentViewSession | null {
  try {
    const value = window.sessionStorage.getItem(STORAGE_KEY);
    if (!value) return null;
    const session = JSON.parse(value) as ResidentViewSession;
    if (!session.resident?.id || !session.resident?.name || !Number.isFinite(session.resident.lat) || !Number.isFinite(session.resident.lng)) {
      return null;
    }
    return session;
  } catch {
    return null;
  }
}

export function ResidentViewProvider({ children }: { children: ReactNode }) {
  const [residentView, setResidentView] = useState<ResidentViewSession | null>(readResidentView);

  const startResidentView = useCallback((session: ResidentViewSession) => {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(session));
    setResidentView(session);
  }, []);

  const endResidentView = useCallback(() => {
    window.sessionStorage.removeItem(STORAGE_KEY);
    setResidentView(null);
  }, []);

  return (
    <ResidentViewContext.Provider value={{ residentView, startResidentView, endResidentView }}>
      {children}
    </ResidentViewContext.Provider>
  );
}

export function useResidentView(): ResidentViewContextValue {
  const context = useContext(ResidentViewContext);
  if (!context) throw new Error('useResidentView must be used inside ResidentViewProvider.');
  return context;
}
