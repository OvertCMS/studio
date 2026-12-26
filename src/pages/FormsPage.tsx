/**
 * Forms (`/forms`): the open site's headless forms, each with its status and what was sent, and one
 * form's submissions (`/forms/:slug`, forms/Inbox.tsx). An older server has no forms: the page says
 * so in place of an error.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { forms as api } from "../lib/api";
import { formsUnsupported } from "../lib/forms";
import { allows } from "../lib/permissions";
import { store, useStore } from "../lib/store";
import type { Form } from "../lib/types";
import { navigate } from "../router";
import { Button, Empty, MenuButton, NoMatch, SearchBox } from "../ui/controls";
import { DeleteForm, Inbox } from "./forms/Inbox";
import { EmbedDialog } from "./forms/Embed";
import { FormEditor, StatusMark } from "./forms/FormEditor";
import { Loading, Time, cancelled, errorText } from "./settings/kit";
import "../styles/pages.css";
import "../styles/forms.css";

function FormList({ onUnsupported }: { onUnsupported: (err: unknown) => boolean }) {
  const s = useStore();
  const canManage = allows(s.user, "forms.change");
  const [list, setList] = useState<Form[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [dialog, setDialog] = useState<{ kind: "new" } | { kind: "edit" | "embed" | "delete"; form: Form } | null>(null);
  const live = useRef(true);
  const load = useCallback(() => {
    api.list().then(
      (v) => {
        if (!live.current) return;
        setList(v);
        setError(null);
      },
      (err: unknown) => {
        if (live.current && !cancelled(err) && !onUnsupported(err)) setError(errorText(err));
      },
    );
  }, [onUnsupported]);
  useEffect(() => {
    live.current = true;
    load();
    return () => void (live.current = false);
  }, [load]);
  const close = () => setDialog(null);
  const needle = q.trim().toLowerCase();
  const shown = (list ?? []).filter((f) => !needle || `${f.name} ${f.slug} ${f.description ?? ""}`.toLowerCase().includes(needle));
  const create = (
    <Button kind="primary" icon="plus" onClick={() => setDialog({ kind: "new" })} data-form-new="">
      New form
    </Button>
  );
  return (
    <>
      <header className="page-bar fm-bar" data-tauri-drag-region="deep">
        <h1>Forms</h1>
        {list && list.length > 0 && <span className="page-bar-meta num">{list.length === 1 ? "1 form" : `${list.length} forms`}</span>}
        <span className="page-bar-fill" />
        {list && list.length > 0 && (
          <div className="fm-bar-search">
            <SearchBox value={q} onChange={setQ} placeholder="Search forms" />
          </div>
        )}
        {canManage && list && list.length > 0 && create}
      </header>
      <div className="fm-scroll">
        {error && !list ? (
          <div className="fm-empty">
            <Empty
              icon="warning"
              title="Could not load forms"
              action={
                <Button kind="outline" onClick={load}>
                  Try again
                </Button>
              }
            >
              {error}
            </Empty>
          </div>
        ) : !list ? (
          <Loading />
        ) : list.length === 0 ? (
          <div className="fm-empty">
            <Empty
              icon="forms"
              title="No forms yet"
              action={
                canManage ? (
                  <Button kind="primary" icon="plus" onClick={() => setDialog({ kind: "new" })} data-form-create-empty="">
                    New form
                  </Button>
                ) : undefined
              }
            >
              Collect messages, sign-ups and answers from your site.
            </Empty>
          </div>
        ) : shown.length === 0 ? (
          <div className="fm-empty">
            <NoMatch title="No forms match" onClear={() => setQ("")} />
          </div>
        ) : (
          <table className="htable fm-forms" data-forms={list.length}>
            <thead>
              <tr>
                <th>Name</th>
                <th>Status</th>
                <th className="fm-num">New</th>
                <th className="fm-num">Total</th>
                <th className="fm-when">Last sent</th>
                <th>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {shown.map((f) => {
                const open = () => navigate({ name: "forms", slug: f.slug });
                const n = f.submissionCounts;
                return (
                  <tr
                    key={f.id}
                    className="clickable"
                    tabIndex={0}
                    onClick={open}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && e.target === e.currentTarget) open();
                    }}
                    data-form={f.slug}
                  >
                    <td className="fm-name">
                      <span className="fm-name-main" data-tip={f.name} data-tip-overflow="">
                        {f.name}
                      </span>
                      <span className="fm-name-slug mono" data-tip={f.slug} data-tip-overflow="">
                        {f.slug}
                      </span>
                    </td>
                    <td>
                      <StatusMark status={f.status} />
                    </td>
                    <td className="fm-num">{n?.new ? <strong>{n.new.toLocaleString()}</strong> : <span className="muted">0</span>}</td>
                    <td className="fm-num">{(n?.total ?? 0).toLocaleString()}</td>
                    <td className="fm-when">
                      <Time iso={f.lastSubmissionAt} />
                    </td>
                    <td className="fm-actions" onClick={(e) => e.stopPropagation()}>
                      <MenuButton
                        title="More"
                        kind="quiet"
                        items={[
                          { label: "Use on the site", icon: "code", onSelect: () => setDialog({ kind: "embed", form: f }) },
                          ...(canManage
                            ? ([{ label: "Edit form", icon: "settings", onSelect: () => setDialog({ kind: "edit", form: f }) }, "-", { label: "Delete form", icon: "trash", danger: true, onSelect: () => setDialog({ kind: "delete", form: f }) }] as const)
                            : []),
                        ]}
                      />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
      {dialog?.kind === "embed" && <EmbedDialog form={dialog.form} onClose={close} />}
      {(dialog?.kind === "new" || dialog?.kind === "edit") && (
        <FormEditor
          form={dialog.kind === "edit" ? dialog.form : null}
          onClose={close}
          onSaved={(form) => {
            if (dialog.kind === "new") {
              store.toast(`Created ${form.name}.`, "success");
              navigate({ name: "forms", slug: form.slug });
              return;
            }
            close();
            store.toast("Saved.", "success");
            load();
          }}
        />
      )}
      {dialog?.kind === "delete" && (
        <DeleteForm
          form={dialog.form}
          onClose={close}
          onDeleted={() => {
            close();
            load();
          }}
        />
      )}
    </>
  );
}

export default function FormsPage({ slug }: { slug: string | null }) {
  const s = useStore();
  const [unsupported, setUnsupported] = useState(false);
  useEffect(() => setUnsupported(false), [s.slug]);
  const onUnsupported = useCallback((err: unknown) => {
    const old = formsUnsupported(err);
    if (old) setUnsupported(true);
    return old;
  }, []);
  const message = (icon: string, title: string, text?: string) => (
    <>
      <header className="page-bar fm-bar" data-tauri-drag-region="deep">
        <h1>Forms</h1>
      </header>
      <div className="page-center">
        <Empty icon={icon} title={title}>
          {text}
        </Empty>
      </div>
    </>
  );
  return (
    <div className="fm-page" data-page="forms">
      {s.loadError && !s.ready ? (
        message("warning", "The site could not be opened", s.loadError)
      ) : !s.ready ? (
        <>
          <header className="page-bar fm-bar" data-tauri-drag-region="deep">
            <h1>Forms</h1>
          </header>
          <div className="fm-scroll">
            <Loading />
          </div>
        </>
      ) : !allows(s.user, "forms.read") ? (
        message("lock", "No access to forms", "Ask an admin to give your account access.")
      ) : unsupported ? (
        <div className="fm-old" data-forms-unsupported="">
          {message("forms", "Forms need an update", "Update the OvertCMS server this site runs on to use forms.")}
        </div>
      ) : slug ? (
        <Inbox key={`${s.slug}/${slug}`} slug={slug} onUnsupported={onUnsupported} />
      ) : (
        <FormList key={s.slug} onUnsupported={onUnsupported} />
      )}
    </div>
  );
}
