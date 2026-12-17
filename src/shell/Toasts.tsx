/** Short messages at the bottom of the window, with an optional action or link. */
import { useStore } from "../lib/store";
import { cx } from "../ui/controls";

export function Toasts() {
  const s = useStore();
  return (
    <div className="toasts" role="status" aria-live="polite">
      {s.toasts.map((t) => (
        <div key={t.id} className={cx("toast", `toast-${t.tone}`)} data-toast={t.tone}>
          <span>{t.text}</span>
          {t.action && (
            <button
              type="button"
              onClick={() => {
                t.action!.run();
                s.dismiss(t.id);
              }}
            >
              {t.action.label}
            </button>
          )}
          {t.href && /^https?:\/\//i.test(t.href.url) && (
            <a href={t.href.url} target="_blank" rel="noopener">
              {t.href.label}
            </a>
          )}
        </div>
      ))}
    </div>
  );
}
