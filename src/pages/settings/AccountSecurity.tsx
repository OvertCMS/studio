/**
 * Settings › Account, for the signed-in account: the profile (photo from
 * Media, name, title, bio, time zone, language, the author entry it writes as, its ID), the
 * password (and Core's suggestion to change it), two-step sign-in with an authenticator app,
 * security keys and passkeys, and signing out of every device. Core keeps no list of one's own
 * sessions, so there is no table of them.
 */
import { useEffect, useState } from "react";
import { desktop, isLocalCore } from "../../desktop/desktop";
import { auth, people } from "../../lib/api";
import { store, useStore } from "../../lib/store";
import { cloudLink, cloudLinkAppUrl, useCloudLinkUser } from "../../lib/sync/cloudLink";
import type { User } from "../../lib/types";
import { useUnsaved } from "../../lib/unsaved";
import { ChangePasswordForm, SecurityKeysBody, displayName, signOut, signOutEverywhere } from "../../shell/Account";
import { EnrollTotp } from "../../shell/Auth";
import { Avatar } from "../../ui/Avatar";
import { Badge, Button, Modal, Popover } from "../../ui/controls";
import { TimeZoneSelect } from "../../ui/TimeZoneSelect";
import { Icon } from "../../ui/Icon";
import { LanguageSelect } from "../../ui/LanguageSelect";
import { Select } from "../../ui/Select";
import { Confirm, CopyValue, Row, Section, cancelled, errorText } from "./kit";
import { scaled } from "../../ui/scale";

/** Post types whose entries are people (an author, a team member): one of them can be "you". */
const PEOPLE = /author|person|people|team|staff|writer|contributor|member/i;

type Draft = { displayName: string; title: string; bio: string; timezone: string; locale: string; linkedAuthorEntryId: string; avatarAssetId: string };
const draftOf = (u: User | null): Draft => ({
  displayName: u?.displayName ?? "",
  title: u?.title ?? "",
  bio: u?.bio ?? "",
  timezone: u?.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
  locale: u?.locale ?? "",
  linkedAuthorEntryId: u?.linkedAuthorEntryId ?? "",
  avatarAssetId: u?.avatarAssetId ?? "",
});

function Profile() {
  const s = useStore();
  const user = s.user;
  const [d, setD] = useState<Draft>(() => draftOf(user));
  const [busy, setBusy] = useState(false);
  const [issues, setIssues] = useState<Record<string, string>>({});
  const [picking, setPicking] = useState<DOMRect | null>(null);
  const base = draftOf(user);
  const set = (k: keyof Draft, v: string) => setD((x) => ({ ...x, [k]: v }));
  const changed = (Object.keys(d) as (keyof Draft)[]).filter((k) => d[k].trim() !== base[k].trim());
  useUnsaved(changed.length > 0);
  if (!user) return null;
  const authors = s.schema.postTypes.filter((p) => p.kind === "collection" && PEOPLE.test(`${p.slug} ${p.pluralName}`)).flatMap((p) => s.list(p.slug).map((e) => ({ id: e.id, label: `${s.label(e)} · ${p.singularName}` })));
  const images = s.assets.filter((a) => a.kind === "image");
  const save = async () => {
    setBusy(true);
    setIssues({});
    try {
      const body = Object.fromEntries(changed.map((k) => [k, d[k].trim()]));
      const next = await people.updateProfile(user.id, body);
      store.user = { ...store.user!, ...next, mfaEnabled: next.mfaEnabled ?? store.user?.mfaEnabled };
      store.emit();
      setD(draftOf(store.user));
      store.toast("Profile saved.", "success");
    } catch (err) {
      if (cancelled(err)) return;
      const e = err as { issues?: { field?: string; message: string }[] };
      if (e.issues?.length) setIssues(Object.fromEntries(e.issues.map((i) => [i.field ?? "form", i.message])));
      else store.toast(errorText(err), "error");
    } finally {
      setBusy(false);
    }
  };
  const name = d.displayName.trim() || displayName(user);
  return (
    <Section title="Profile" id="profile">
      <Row label="Profile photo" desc={images.length ? "An image from this site's Media." : "Upload an image to Media to use one."}>
        {images.length > 0 ? (
          <button type="button" className="set-avatar" aria-label="Change profile photo" aria-haspopup="dialog" data-tip="Change photo" onClick={(e) => setPicking(e.currentTarget.getBoundingClientRect())} data-profile-photo="">
            <Avatar name={name} assetId={d.avatarAssetId || undefined} size={40} />
          </button>
        ) : (
          <span className="set-avatar">
            <Avatar name={name} size={40} />
          </span>
        )}
      </Row>
      <Row label="Full name" htmlFor="me-name" error={issues.displayName}>
        <input id="me-name" className="input set-input" value={d.displayName} maxLength={120} autoComplete="name" onChange={(e) => set("displayName", e.target.value)} data-profile-name="" />
      </Row>
      <Row label="Title" desc="Shown beside your name on your work." htmlFor="me-title">
        <input id="me-title" className="input set-input" value={d.title} maxLength={120} placeholder="Editor in chief" onChange={(e) => set("title", e.target.value)} />
      </Row>
      <Row label="Bio" htmlFor="me-bio" wide>
        <textarea id="me-bio" className="input textarea" rows={3} maxLength={2000} value={d.bio} onChange={(e) => set("bio", e.target.value)} />
      </Row>
      <Row label="Time zone" desc="Times in Studio's lists and the audit log." htmlFor="me-tz" error={issues.timezone}>
        <TimeZoneSelect id="me-tz" look="inline" value={d.timezone} onChange={(v) => set("timezone", v)} data-profile-timezone="" />
      </Row>
      <Row label="Language" desc="The language you work in." htmlFor="me-locale">
        <LanguageSelect id="me-locale" look="inline" value={d.locale} placeholder="Select" onChange={(v) => set("locale", v)} data-profile-locale="" />
      </Row>
      {authors.length > 0 && (
        <Row label="You as an author" desc="The entry your name links to on the site." htmlFor="me-author">
          <Select<string>
            id="me-author"
            look="inline"
            value={d.linkedAuthorEntryId}
            options={[{ value: "", label: "None" }, "-", ...(!authors.some((a) => a.id === d.linkedAuthorEntryId) && d.linkedAuthorEntryId ? [{ value: d.linkedAuthorEntryId, label: d.linkedAuthorEntryId }] : []), ...authors.map((a) => ({ value: a.id, label: a.label }))]}
            onChange={(v) => set("linkedAuthorEntryId", v)}
            data-profile-author=""
          />
        </Row>
      )}
      <Row label="Account ID">
        <CopyValue value={user.id} label="Account ID" mono={false} />
      </Row>
      {issues.form && <p className="field-error">{issues.form}</p>}
      {changed.length > 0 && (
        <div className="set-savebar" data-profile-save="">
          <Button kind="ghost" disabled={busy} onClick={() => setD(base)}>
            Discard
          </Button>
          <Button kind="primary" disabled={busy || !d.displayName.trim()} onClick={() => void save()}>
            {busy ? "Saving…" : "Save"}
          </Button>
        </div>
      )}
      {picking && (
        <Popover anchor={{ x: picking.left, y: picking.top, w: picking.width, h: picking.height }} onClose={() => setPicking(null)} placement="bottom-end" className="menu photo-pick" width={scaled(276)} label="Profile photo">
          <div className="photo-grid" role="listbox" aria-label="Images">
            {images.slice(0, 48).map((a) => (
              <button
                key={a.id}
                type="button"
                role="option"
                aria-selected={a.id === d.avatarAssetId}
                aria-label={a.defaultAlt || a.filename}
                className="photo-cell"
                onClick={() => {
                  set("avatarAssetId", a.id);
                  setPicking(null);
                }}
              >
                <img src={a.url} alt="" loading="lazy" />
              </button>
            ))}
          </div>
          {d.avatarAssetId && (
            <>
              <div className="menu-sep" />
              <button
                type="button"
                className="menu-item"
                onClick={() => {
                  set("avatarAssetId", "");
                  setPicking(null);
                }}
              >
                <Icon name="x" size={16} />
                <span>Remove photo</span>
              </button>
            </>
          )}
        </Popover>
      )}
    </Section>
  );
}

export function AccountSettings() {
  const s = useStore();
  const localCore = isLocalCore();
  const linkedUser = useCloudLinkUser();
  const user = s.user;
  const [password, setPassword] = useState(false);
  const [enrolling, setEnrolling] = useState(false);
  const [everywhere, setEverywhere] = useState(false);

  useEffect(() => {
    if (localCore) void cloudLink.session().catch(() => null);
  }, [localCore]);

  if (localCore) {
    return (
      <div className="set-body">
        <Section title="OvertCMS account" id="account">
          {linkedUser ? (
            <>
              <Row label="Signed in as" desc={linkedUser.email}>
                <Button size="sm" kind="outline" onClick={() => void signOut()} data-sign-out="">
                  Sign out
                </Button>
              </Row>
              <Row label="Account & billing" desc="Manage password, two-step sign-in, and your publishing plan on overtcms.com.">
                <Button size="sm" kind="outline" onClick={() => void desktop.openExternal(cloudLinkAppUrl())}>
                  Open account
                </Button>
              </Row>
            </>
          ) : (
            <Row label="Not signed in" desc="Local editing is unlimited on this computer. Sign in when you want to publish a site online.">
              <Button size="sm" kind="primary" onClick={() => s.setUi({ signInOpen: true })} data-sign-in="">
                Sign in
              </Button>
            </Row>
          )}
        </Section>
      </div>
    );
  }
  const dismiss = async () => {
    try {
      const r = await auth.dismissPasswordPrompt();
      store.user = { ...r.user, mfaEnabled: r.user.mfaEnabled ?? store.user?.mfaEnabled };
      store.emit();
    } catch (err) {
      if (!cancelled(err)) store.toast(errorText(err), "error");
    }
  };
  const refreshMe = () =>
    auth.me().then(
      (r) => {
        store.user = r.user;
        store.emit();
      },
      () => undefined,
    );
  return (
    <div className="set-body">
      <Profile />
      <Section title="Password" id="password">
        {user?.passwordChangeRecommended && (
          <div className="notice" data-password-prompt>
            <Icon name="key" size={14} />
            <span>A new password is recommended.</span>
            <Button size="sm" kind="ghost" onClick={() => void dismiss()} data-password-dismiss="">
              Dismiss
            </Button>
          </div>
        )}
        <Row label="Password" desc="At least 12 characters. Other devices stay signed in.">
          <Button size="sm" kind="outline" onClick={() => setPassword(true)} data-password-change="">
            Change password
          </Button>
        </Row>
      </Section>
      <Section title="Two-step sign-in" id="totp">
        <Row label="Authenticator app" desc={user?.mfaEnabled ? "On. A code from the app after your password." : "Off"}>
          {user?.mfaEnabled && <Badge tone="info">On</Badge>}
          <Button size="sm" kind="outline" onClick={() => setEnrolling(true)} data-totp-setup="">
            {user?.mfaEnabled ? "Set up again" : "Set up"}
          </Button>
        </Row>
      </Section>
      <Section title="Security keys" id="keys">
        <SecurityKeysBody />
      </Section>
      <Section title="Sessions" id="sessions">
        <Row label="Sign out of all devices" desc="Ends every session of this account, this one too. Use it after signing in on a shared or lost device.">
          <Button size="sm" kind="outline" onClick={() => setEverywhere(true)} data-logout-all="">
            Sign out of all devices
          </Button>
        </Row>
      </Section>
      {password && (
        <Modal title="Change password" onClose={() => setPassword(false)} width={400}>
          <ChangePasswordForm
            onCancel={() => setPassword(false)}
            onDone={() => {
              setPassword(false);
              void refreshMe();
            }}
          />
        </Modal>
      )}
      {enrolling && (
        <div className="auth-overlay" role="dialog" aria-modal="true" aria-label="Two-step sign-in">
          <EnrollTotp
            siteName={s.site?.name ?? "Studio"}
            onCancel={() => setEnrolling(false)}
            onDone={() => {
              setEnrolling(false);
              store.toast("Two-step sign-in is on.", "success");
              void refreshMe();
            }}
          />
        </div>
      )}
      {everywhere && (
        <Confirm title="Sign out of all devices?" action="Sign out" onClose={() => setEverywhere(false)} onConfirm={() => signOutEverywhere()}>
          Every device, this one too.
        </Confirm>
      )}
    </div>
  );
}
