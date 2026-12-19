import { createContext, useCallback, useContext } from 'react';

export interface Toast {
  id: number;
  message: string;
  type: 'success' | 'error' | 'info';
}

export interface ToastContextType {
  addToast: (message: string, type: Toast['type']) => void;
}

export const ToastContext = createContext<ToastContextType>({ addToast: () => {} });
export const useToast = () => useContext(ToastContext);

/** For fire-and-forget actions (file downloads): shows a failure as an error toast instead of an unhandled rejection. */
export function useToastOnError() {
  const { addToast } = useToast();
  return useCallback((task: Promise<unknown>, fallback = 'Download failed') => {
    task.catch((err: unknown) => addToast((err as Error).message || fallback, 'error'));
  }, [addToast]);
}
