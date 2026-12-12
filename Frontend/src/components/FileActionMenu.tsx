import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { MoreVertical } from "lucide-react";

interface FileActionMenuProps {
  isOpen: boolean;
  onToggle: () => void;
  onClose: () => void;
  buttonLabel: string;
  children: ReactNode;
}

const VIEWPORT_PADDING = 8;
const TRIGGER_GAP = 6;

export default function FileActionMenu({
  isOpen,
  onToggle,
  onClose,
  buttonLabel,
  children,
}: FileActionMenuProps) {
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const wasOpenRef = useRef(false);
  const keyboardCloseRef = useRef(false);
  const inFlightActionsRef = useRef<Set<string>>(new Set());

  const updatePosition = useCallback(() => {
    const button = buttonRef.current;
    const menu = menuRef.current;
    if (!button || !menu) return;

    const triggerRect = button.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;

    // Close automatically if the trigger was scrolled completely out of view.
    if (
      triggerRect.bottom < 0 ||
      triggerRect.top > viewportHeight ||
      triggerRect.right < 0 ||
      triggerRect.left > viewportWidth
    ) {
      onClose();
      return;
    }

    // Default to opening upward above the three-dot button.
    let top = triggerRect.top - menuRect.height - TRIGGER_GAP;
    if (
      top < VIEWPORT_PADDING &&
      triggerRect.bottom + TRIGGER_GAP + menuRect.height <=
        viewportHeight - VIEWPORT_PADDING
    ) {
      top = triggerRect.bottom + TRIGGER_GAP;
    } else {
      top = Math.max(
        VIEWPORT_PADDING,
        Math.min(top, viewportHeight - menuRect.height - VIEWPORT_PADDING),
      );
    }

    let left = triggerRect.right - menuRect.width;
    left = Math.max(
      VIEWPORT_PADDING,
      Math.min(left, viewportWidth - menuRect.width - VIEWPORT_PADDING),
    );

    menu.style.top = `${top}px`;
    menu.style.left = `${left}px`;
    menu.style.visibility = "visible";
  }, [onClose]);

  useLayoutEffect(() => {
    if (!isOpen) return;
    updatePosition();
  }, [isOpen, updatePosition, children]);

  useLayoutEffect(() => {
    if (!isOpen) return;

    const firstItem = menuRef.current?.querySelector<HTMLButtonElement>(
      '[role="menuitem"]:not(:disabled)',
    );
    firstItem?.focus();
  }, [isOpen]);

  useEffect(() => {
    if (isOpen) {
      wasOpenRef.current = true;
      keyboardCloseRef.current = false;
      return;
    }

    if (wasOpenRef.current && keyboardCloseRef.current) {
      buttonRef.current?.focus();
    }

    wasOpenRef.current = false;
    keyboardCloseRef.current = false;
    inFlightActionsRef.current.clear();
  }, [isOpen]);

  const handleMenuKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key === "Escape") {
        event.preventDefault();
        keyboardCloseRef.current = true;
        onClose();
        buttonRef.current?.focus();
        return;
      }

      if (event.key === "Enter" || event.key === " ") {
        keyboardCloseRef.current = true;
      }

      const menu = menuRef.current;
      if (!menu) return;

      const items = Array.from(
        menu.querySelectorAll<HTMLButtonElement>(
          '[role="menuitem"]:not(:disabled)',
        ),
      );
      if (items.length === 0) return;

      const currentIndex = items.indexOf(
        document.activeElement as HTMLButtonElement,
      );

      if (event.key === "ArrowDown") {
        event.preventDefault();
        const nextIndex =
          currentIndex >= 0 ? (currentIndex + 1) % items.length : 0;
        items[nextIndex]?.focus();
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        const previousIndex =
          currentIndex > 0 ? currentIndex - 1 : items.length - 1;
        items[previousIndex]?.focus();
      } else if (event.key === "Home") {
        event.preventDefault();
        items[0]?.focus();
      } else if (event.key === "End") {
        event.preventDefault();
        items[items.length - 1]?.focus();
      }
    },
    [onClose],
  );

  const handleMenuBlur = useCallback(
    (event: ReactFocusEvent<HTMLDivElement>) => {
      const nextTarget = event.relatedTarget;
      if (
        nextTarget instanceof Node &&
        (menuRef.current?.contains(nextTarget) ||
          buttonRef.current?.contains(nextTarget))
      ) {
        return;
      }

      onClose();
    },
    [onClose],
  );

  const handleTriggerBlur = useCallback(
    (event: ReactFocusEvent<HTMLButtonElement>) => {
      const nextTarget = event.relatedTarget;
      if (
        nextTarget instanceof Node &&
        (menuRef.current?.contains(nextTarget) ||
          buttonRef.current?.contains(nextTarget))
      ) {
        return;
      }

      onClose();
    },
    [onClose],
  );

  const handleActionClickCapture = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      const target = event.target;
      if (!(target instanceof Element)) return;

      const action = target.closest<HTMLButtonElement>(
        '[role="menuitem"]',
      );
      if (!action || !menuRef.current?.contains(action) || action.disabled) {
        return;
      }

      const actionKey =
        action.dataset.actionKey || action.textContent?.trim() || "action";
      if (inFlightActionsRef.current.has(actionKey)) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }

      inFlightActionsRef.current.add(actionKey);
    },
    [],
  );

  useEffect(() => {
    if (!isOpen) return;

    const handleScrollOrResize = () => {
      updatePosition();
    };

    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (
        buttonRef.current?.contains(target) ||
        menuRef.current?.contains(target)
      ) {
        return;
      }
      onClose();
    };

    window.addEventListener("scroll", handleScrollOrResize, true);
    window.addEventListener("resize", handleScrollOrResize);
    document.addEventListener("mousedown", handlePointerDown);

    return () => {
      window.removeEventListener("scroll", handleScrollOrResize, true);
      window.removeEventListener("resize", handleScrollOrResize);
      document.removeEventListener("mousedown", handlePointerDown);
    };
  }, [isOpen, onClose, updatePosition]);

  return (
    <div className="relative inline-flex">
      <button
        ref={buttonRef}
        type="button"
        onClick={onToggle}
        onBlur={handleTriggerBlur}
        className="rounded-lg p-2 text-slate-400 hover:bg-slate-200 hover:text-slate-700"
        aria-label={buttonLabel}
        aria-haspopup="menu"
        aria-expanded={isOpen}
      >
        <MoreVertical size={18} />
      </button>

      {isOpen &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            aria-label={buttonLabel}
            onBlur={handleMenuBlur}
            onClickCapture={handleActionClickCapture}
            onKeyDown={handleMenuKeyDown}
            style={{
              position: "fixed",
              top: "0px",
              left: "0px",
              zIndex: 50,
              visibility: "hidden",
              maxHeight: "calc(100vh - 16px)",
            }}
            className="max-h-[calc(100vh-16px)] min-w-48 max-w-[calc(100vw-16px)] overflow-y-auto rounded-xl border border-slate-200 bg-white p-1 shadow-lg"
          >
            {children}
          </div>,
          document.body,
        )}
    </div>
  );
}
