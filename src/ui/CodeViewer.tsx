/**
 * Plain text the way a machine reads it (robots.txt, a sitemap, a webhook payload): monospaced,
 * scrollable, with line numbers and one Copy button. Used by Search & AI's previews, webhook
 * deliveries and, later, the chat's artifact tabs.
 */
import { useState, type ReactNode } from "react";
import { Button, cx } from "./controls";
import "../styles/pages.css";

export function CodeViewer({ text, label, empty = "Empty", maxHeight = 360, wrap = false, toolbar, className }: { text: string | null; label: string; empty?: string; maxHeight?: number; wrap?: boolean; toolbar?: ReactNode; className?: string }) {
  const [copied, setCopied] = useState(false);
  const lines = text === null ? [] : text.replace(/\n$/, "").split("\n");
  const copy = () => {
    if (text === null) return;
    void navigator.clipboard?.writeText(text).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1400);
      },
      () => undefined,
    );
  };
  return (
    <figure className={cx("code-view", className)} aria-label={label} data-code-view>
      <figcaption className="code-bar">
        <span className={cx("code-label mono", Boolean(toolbar) && "sr-only")}>{label}</span>
        {toolbar}
        <Button size="sm" kind="quiet" icon={copied ? "check" : "copy"} onClick={copy} disabled={text === null || text === ""} data-code-copy="">
          {copied ? "Copied" : "Copy"}
        </Button>
      </figcaption>
      {text === null ? (
        <div className="code-empty">
          <span className="spinner" />
        </div>
      ) : text === "" ? (
        <p className="code-empty muted">{empty}</p>
      ) : (
        <pre className={cx("code-body", wrap && "wrap")} style={{ maxHeight }} tabIndex={0}>
          <code>
            {lines.map((l, i) => (
              <span key={i} className="code-line">
                <span className="code-n" aria-hidden="true">
                  {i + 1}
                </span>
                <span className="code-t">{l || " "}</span>
              </span>
            ))}
          </code>
        </pre>
      )}
    </figure>
  );
}
