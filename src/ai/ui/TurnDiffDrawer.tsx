/**
 * Compact per-turn file diff pill & expandable unified diff drawer for workspace code edits.
 */
import { useState } from "react";
import { workspaceApi } from "../../lib/workspace";
import { cx } from "../../ui/controls";
import { Icon } from "../../ui/Icon";
import type { TurnDiffSummary } from "../types";

export function TurnDiffDrawer({ summary, undone }: { summary: TurnDiffSummary; undone?: boolean }) {
  const [open, setOpen] = useState(false);
  const [activeFile, setActiveFile] = useState<string | null>(null);
  const [diffs, setDiffs] = useState<Record<string, { loading: boolean; text?: string; error?: string; truncated?: boolean }>>({});

  if (undone || summary.fileCount === 0) return null;

  const toggleFile = (path: string) => {
    if (activeFile === path) {
      setActiveFile(null);
      return;
    }
    setActiveFile(path);
    if (diffs[path]?.text !== undefined || diffs[path]?.loading) return;
    setDiffs((prev) => ({ ...prev, [path]: { loading: true } }));
    void workspaceApi
      .fileDiff(summary.fromCommit, summary.toCommit, path)
      .then((res) => {
        setDiffs((prev) => ({ ...prev, [path]: { loading: false, text: res.diff, truncated: res.truncated } }));
      })
      .catch((err) => {
        setDiffs((prev) => ({
          ...prev,
          [path]: { loading: false, error: err instanceof Error ? err.message : "Could not load diff." },
        }));
      });
  };

  return (
    <div className={cx("turn-diff", open && "open")} data-turn-diff="">
      <button type="button" className="turn-diff-toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <Icon name="code" size={13} />
        <span>
          {summary.fileCount} {summary.fileCount === 1 ? "file" : "files"} changed
        </span>
        <span className="diff-counts">
          {summary.totalAdded > 0 && <span className="diff-add">+{summary.totalAdded}</span>}
          {summary.totalRemoved > 0 && <span className="diff-del">−{summary.totalRemoved}</span>}
        </span>
        <Icon name={open ? "chevron-down" : "chevron-right"} size={13} className="turn-diff-chev" />
      </button>
      {open && (
        <div className="turn-diff-body">
          <ul className="turn-diff-files">
            {summary.files.map((f) => {
              const selected = activeFile === f.path;
              const entry = diffs[f.path];
              return (
                <li key={f.path} className={cx("turn-diff-file", selected && "open")}>
                  <button type="button" className="turn-diff-file-btn" onClick={() => toggleFile(f.path)} aria-expanded={selected}>
                    <span className="mono turn-diff-path">{f.path}</span>
                    <span className="diff-counts">
                      {f.binary ? (
                        <span className="muted small">binary</span>
                      ) : (
                        <>
                          {f.added > 0 && <span className="diff-add">+{f.added}</span>}
                          {f.removed > 0 && <span className="diff-del">−{f.removed}</span>}
                        </>
                      )}
                    </span>
                  </button>
                  {selected && (
                    <div className="turn-diff-patch">
                      {entry?.loading && <p className="muted small">Loading diff…</p>}
                      {entry?.error && <p className="field-error small">{entry.error}</p>}
                      {entry?.text !== undefined && (
                        <pre className="turn-diff-pre mono">
                          {entry.text.split("\n").map((line, i) => (
                            <span
                              key={i}
                              className={cx(
                                "turn-diff-line",
                                line.startsWith("+") && !line.startsWith("+++") && "add",
                                line.startsWith("-") && !line.startsWith("---") && "del",
                                line.startsWith("@@") && "hunk",
                              )}
                            >
                              {line}
                            </span>
                          ))}
                        </pre>
                      )}
                      {entry?.truncated && <p className="muted small">Diff truncated at 64 KB.</p>}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}
