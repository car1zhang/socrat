"use client";

import * as Toast from "@radix-ui/react-toast";
import {
  createContext,
  useCallback,
  useContext,
  useRef,
  useState,
  type ReactNode,
} from "react";

export interface ToastInput {
  title: string;
  /** Small mono tag on the left; defaults to "SSE". */
  tag?: string;
  actionLabel?: string;
  onAction?: () => void;
}

interface ToastItem extends ToastInput {
  id: number;
}

const Ctx = createContext<{ toast: (t: ToastInput) => void }>({
  toast: () => {},
});

export function Toaster({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const nextId = useRef(1);

  const toast = useCallback((t: ToastInput) => {
    const id = nextId.current++;
    setItems((prev) => [...prev.slice(-4), { ...t, id }]);
  }, []);

  const remove = (id: number) =>
    setItems((prev) => prev.filter((t) => t.id !== id));

  return (
    <Ctx.Provider value={{ toast }}>
      <Toast.Provider swipeDirection="right" duration={6000}>
        {children}
        {items.map((t) => (
          <Toast.Root
            key={t.id}
            className="toast"
            onOpenChange={(open) => {
              if (!open) remove(t.id);
            }}
          >
            <span className="k">{t.tag ?? "SSE"}</span>
            <Toast.Description>{t.title}</Toast.Description>
            {t.onAction && (
              <Toast.Action altText={t.actionLabel ?? "View"} asChild>
                <button className="act" onClick={t.onAction}>
                  {t.actionLabel ?? "View"}
                </button>
              </Toast.Action>
            )}
          </Toast.Root>
        ))}
        <Toast.Viewport className="toast-viewport" />
      </Toast.Provider>
    </Ctx.Provider>
  );
}

export const useToast = () => useContext(Ctx);
