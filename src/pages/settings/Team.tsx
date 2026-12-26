/**
 * Settings → Organization & team: the organization's name, two-step policy and which emails Core
 * sends, the people in it (open one for their profile, role, the collections they may work in,
 * two-step reset, sessions and a password reset) and the invitations (with the same collection
 * access). Core asks for a fresh second step where it wants one (roles, two-step resets, owner and
 * admin invitations, the two-step policy).
 */
import { useEffect, useState } from "react";
import { desktopInfo } from "../../desktop/desktop";
import { org as orgApi, people } from "../../lib/api";
import { ROLES } from "../../lib/permissions";
import { store, useStore } from "../../lib/store";
import { useUnsaved } from "../../lib/unsaved";
import type { Invitation, MfaPolicy, Organization, SeatUsage, User } from "../../lib/types";
import { Badge, Button, FieldShell, Modal, Switch, TextInput, cx } from "../../ui/controls";
import { Select } from "../../ui/Select";
import { Confirm, Loading, OneTimeSecret, Row, Section, Time, cancelled, errorText, useLoad } from "./kit";

const roleLabel = (role: string | undefined) => ROLES.find((r) => r.value === role)?.label ?? role ?? "—";

const MFA_POLICIES: { value: MfaPolicy; label: string }[] = [
  { value: "optional", label: "Optional" },
  { value: "required_for_publishers_and_admins", label: "Required for editors and admins" },
  { value: "required_for_all", label: "Required for everyone" },
];

/** Core's email categories (domain NotificationSettings); a missing one counts as on. */
const NOTIFICATIONS = [
  { key: "sendInvitations", label: "Invitation emails", desc: "Email people their invitation. Off, you share the link yourself." },
  { key: "securityAlerts", label: "Security alerts", desc: "Email people about new sign-ins, password and two-step changes." },
  { key: "agentKillSwitchAlerts", label: "Agent pause alerts", desc: "Email admins when agent writes are paused or resumed." },
] as const;

/** Which collections someone may work in: every one (Core's empty list), or the ones ticked. */
function CollectionAccess({ value, onChange, disabled }: { value: string[]; onChange: (v: string[]) => void; disabled?: boolean }) {
  const s = useStore();
  const types = s.schema.postTypes;
  const all = value.length === 0 || value.includes("*");
  return (
    <div className="access-pick" data-access={all ? "all" : value.join(",")}>
      <Select<"all" | "some">
        value={all ? "all" : "some"}
        disabled={disabled}
        label="Collections"
        options={[
          { value: "all", label: "All collections" },
          { value: "some", label: "Only some" },
        ]}
        onChange={(v) => onChange(v === "all" ? [] : types.slice(0, 1).map((p) => p.slug))}
        data-access-mode=""
      />
      {!all && (
        <div className="access-list">
          {types.map((p) => (
            <label key={p.slug} className="check-line">
              <input
                type="checkbox"
                checked={value.includes(p.slug)}
                disabled={disabled}
                onChange={(e) => {
                  const next = e.target.checked ? [...value, p.slug] : value.filter((x) => x !== p.slug);
                  if (next.length) onChange(next);
                }}
                data-access-type={p.slug}
              />
              <span>{p.pluralName || p.singularName || p.slug}</span>
            </label>
          ))}
        </div>
      )}
    </div>
  );
}

function OrganizationSection() {
  const s = useStore();
  const { value: org, error, set } = useLoad<Organization>(() => orgApi.get());
  const [name, setName] = useState("");
  const [policy, setPolicy] = useState<string>("optional");
  const [notes, setNotes] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const noteOf = (o: Organization) => Object.fromEntries(NOTIFICATIONS.map((n) => [n.key, o.notifications?.[n.key] !== false]));
  useEffect(() => {
    if (!org) return;
    setName(org.name);
    setPolicy(org.mfaPolicy);
    setNotes(noteOf(org));
  }, [org]);
  const can = s.allows("org.update");
  const notesDirty = Boolean(org) && JSON.stringify(notes) !== JSON.stringify(noteOf(org!));
  const dirty = Boolean(org) && (name.trim() !== org!.name || policy !== org!.mfaPolicy || notesDirty);
  useUnsaved(can && dirty);
  if (error) return <p className="field-error">{error}</p>;
  if (!org) return <Loading />;
  const save = async () => {
    setBusy(true);
    try {
      const next = await orgApi.update({ ...(name.trim() !== org.name ? { name: name.trim() } : {}), ...(policy !== org.mfaPolicy ? { mfaPolicy: policy as MfaPolicy } : {}), ...(notesDirty ? { notifications: notes } : {}) });
      set(next);
      store.toast("Organization saved.", "success");
    } catch (err) {
      if (!cancelled(err)) store.toast(errorText(err), "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section title="Organization" id="organization">
      <fieldset className="fset set-form" disabled={!can}>
        <FieldShell label="Name" htmlFor="org-name">
          <TextInput id="org-name" value={name} onChange={(v) => setName(v ?? "")} maxLength={120} />
        </FieldShell>
        <FieldShell label="Two-step sign-in" htmlFor="org-mfa">
          <Select<string> id="org-mfa" look="inline" value={policy} options={MFA_POLICIES} onChange={setPolicy} data-org-mfa="" />
        </FieldShell>
        <p className="set-sub">Emails</p>
        {NOTIFICATIONS.map((n) => (
          <Row key={n.key} label={n.label} desc={n.desc} id={`notify-${n.key}`}>
            <Switch checked={notes[n.key] ?? true} onChange={(v) => setNotes({ ...notes, [n.key]: v })} label={n.label} disabled={!can} />
          </Row>
        ))}
        {can && (
          <div className="set-buttons">
            <Button kind="primary" disabled={!dirty || busy || !name.trim()} onClick={() => void save()} data-org-save="">
              {busy ? "Saving…" : "Save"}
            </Button>
          </div>
        )}
      </fieldset>
    </Section>
  );
}

/** One person: profile, role, and the account actions an admin may take. */
function PersonDialog({ user, onClose, onChanged }: { user: User; onClose: () => void; onChanged: () => void }) {
  const s = useStore();
  const me = s.user?.id === user.id;
  const owner = user.role === "owner";
  const mayTouch = !me && (!owner || s.allows("people.owners"));
  const [displayName, setDisplayName] = useState(user.displayName ?? "");
  const [title, setTitle] = useState(user.title ?? "");
  const [bio, setBio] = useState(user.bio ?? "");
  const [role, setRole] = useState(String(user.role ?? "viewer"));
  const [access, setAccess] = useState<string[]>(user.allowedPostTypes ?? []);
  const accessDirty = JSON.stringify([...access].sort()) !== JSON.stringify([...(user.allowedPostTypes ?? [])].sort());
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<null | "mfa" | "sessions" | "disable">(null);
  const roles = ROLES.filter((r) => r.value !== "owner" || s.allows("people.owners"));
  const run = async (key: string, action: () => Promise<unknown>, done: string) => {
    setBusy(key);
    try {
      await action();
      store.toast(done, "success");
      onChanged();
    } catch (err) {
      if (!cancelled(err)) store.toast(errorText(err), "error");
    } finally {
      setBusy(null);
      setConfirm(null);
    }
  };
  const roleDirty = mayTouch && (role !== user.role || accessDirty);
  const profileDirty = displayName.trim() !== (user.displayName ?? "") || title.trim() !== (user.title ?? "") || bio.trim() !== (user.bio ?? "");
  const disabled = user.status === "disabled";
  const who = user.displayName || user.email;
  const save = async () => {
    setBusy("save");
    let saved = false;
    try {
      if (profileDirty) {
        await people.updateProfile(user.id, { displayName: displayName.trim(), title: title.trim(), bio: bio.trim() });
        saved = true;
      }
      if (roleDirty) await people.setRole(user.id, { ...(role !== user.role ? { role } : {}), ...(accessDirty ? { allowedPostTypes: access } : {}) });
      store.toast(roleDirty && role !== user.role ? `${who} is now ${roleLabel(role).toLowerCase()}.` : "Saved.", "success");
      onChanged();
      onClose();
    } catch (err) {
      if (!cancelled(err)) store.toast(errorText(err), "error");
      if (saved) onChanged();
    } finally {
      setBusy(null);
    }
  };
  return (
    <Modal
      title={who}
      onClose={onClose}
      width={480}
      footer={
        <>
          <Button kind="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button kind="primary" disabled={(!profileDirty && !roleDirty) || busy !== null || !displayName.trim()} onClick={() => void save()} data-person-save="">
            {busy === "save" ? "Saving…" : "Save"}
          </Button>
        </>
      }
    >
      <div className="person" data-person={user.id}>
        <p className="muted person-mail">{user.email}</p>
        <div className="set-form">
          <FieldShell label="Name" htmlFor="person-name">
            <TextInput id="person-name" value={displayName} onChange={(v) => setDisplayName(v ?? "")} maxLength={120} />
          </FieldShell>
          <FieldShell label="Title" htmlFor="person-title">
            <TextInput id="person-title" value={title} onChange={(v) => setTitle(v ?? "")} maxLength={120} placeholder="Editor in chief" />
          </FieldShell>
          <FieldShell label="Bio" htmlFor="person-bio">
            <textarea id="person-bio" className="input textarea" rows={2} maxLength={1000} value={bio} onChange={(e) => setBio(e.target.value)} data-person-bio="" />
          </FieldShell>
          {mayTouch && (
            <>
              <FieldShell label="Role" htmlFor="person-role" help={ROLES.find((r) => r.value === role)?.help}>
                <Select<string> id="person-role" value={role} options={roles.map((r) => ({ value: r.value, label: r.label }))} onChange={setRole} disabled={disabled} data-person-role-select="" />
              </FieldShell>
              {role !== "owner" && role !== "admin" && (
                <FieldShell label="Collections" help="The collections they may work in. Owners and admins reach every one.">
                  <CollectionAccess value={access} onChange={setAccess} disabled={disabled} />
                </FieldShell>
              )}
            </>
          )}
        </div>
        {mayTouch && (
          <>
            <div className="set-divider" />
            <ul className="action-list">
              <li>
                <span>Two-step sign-in</span>
                {/* Core's user records do not say whether someone has it on: reset clears whatever there is. */}
                <span className="muted">{user.mfaEnabled === undefined ? "" : user.mfaEnabled ? "On" : "Off"}</span>
                <Button kind="outline" disabled={user.mfaEnabled === false || busy !== null} onClick={() => setConfirm("mfa")} data-person-reset-mfa="">
                  Reset
                </Button>
              </li>
              <li>
                <span>Sessions</span>
                <span />
                <Button kind="outline" disabled={busy !== null} onClick={() => setConfirm("sessions")} data-person-revoke="">
                  Sign out everywhere
                </Button>
              </li>
              <li>
                <span>Password</span>
                <span />
                <Button kind="outline" disabled={busy !== null || disabled} onClick={() => void run("reset", () => people.sendPasswordReset(user.id), `Password reset sent to ${user.email}.`)} data-person-password="">
                  Send reset link
                </Button>
              </li>
              <li>
                <span>Access</span>
                <span className="muted">{disabled ? "Removed" : "Active"}</span>
                {disabled ? (
                  <Button kind="outline" disabled={busy !== null} onClick={() => void run("status", () => people.setRole(user.id, { status: "active" }), `${who} can sign in again.`)}>
                    Restore
                  </Button>
                ) : (
                  <Button kind="danger" disabled={busy !== null} onClick={() => setConfirm("disable")} data-person-remove="">
                    Remove
                  </Button>
                )}
              </li>
            </ul>
          </>
        )}
      </div>
      {confirm === "mfa" && (
        <Confirm title={`Reset two-step sign-in for ${who}?`} action="Reset two-step sign-in" onClose={() => setConfirm(null)} onConfirm={() => run("mfa", () => people.resetMfa(user.id), "Two-step sign-in reset.")}>
          Their current codes stop working. They set it up again at their next sign-in.
        </Confirm>
      )}
      {confirm === "sessions" && (
        <Confirm title={`Sign ${who} out everywhere?`} action="Sign out" onClose={() => setConfirm(null)} onConfirm={() => run("sessions", () => people.revokeSessions(user.id), `${who} is signed out everywhere.`)}>
          They will need to sign in again on every device.
        </Confirm>
      )}
      {confirm === "disable" && (
        <Confirm title={`Remove ${who}?`} action="Remove access" onClose={() => setConfirm(null)} onConfirm={() => run("status", () => people.setRole(user.id, { status: "disabled" }), `${who} can no longer sign in.`)}>
          They can no longer sign in. Their work stays, and you can restore their access later.
        </Confirm>
      )}
    </Modal>
  );
}

function InviteDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const s = useStore();
  const roles = ROLES.filter((r) => r.value !== "owner" || s.allows("people.owners"));
  const [email, setEmail] = useState("");
  const [role, setRole] = useState("editor");
  const [access, setAccess] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [link, setLink] = useState<string | null>(null);
  const scoped = role !== "owner" && role !== "admin" && access.length > 0;
  const submit = async () => {
    setBusy(true);
    try {
      const r = await people.invite({ email: email.trim(), role, ...(scoped ? { allowedPostTypes: access } : {}) });
      if (r.emailSent) {
        store.toast(`Invitation sent to ${email.trim()}.`, "success");
        onDone();
      } else setLink(`${desktopInfo()?.connection?.coreUrl || location.origin}/accept-invite?token=${encodeURIComponent(r.inviteToken)}`);
    } catch (err) {
      if (!cancelled(err)) store.toast(errorText(err), "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      title="Invite someone"
      onClose={link ? onDone : onClose}
      keep={Boolean(link) || busy}
      width={460}
      footer={
        link ? (
          <Button kind="primary" onClick={onDone}>
            Done
          </Button>
        ) : (
          <>
            <Button kind="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button kind="primary" disabled={busy || !/\S+@\S+\.\S+/.test(email)} onClick={() => void submit()} data-invite-send="">
              {busy ? "Inviting…" : "Invite"}
            </Button>
          </>
        )
      }
    >
      {link ? (
        <div className="set-form" data-invite-link>
          <p>No email was sent. Send them this link yourself.</p>
          <OneTimeSecret value={link} label="Invitation link" />
        </div>
      ) : (
        <form
          className="set-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!busy && /\S+@\S+\.\S+/.test(email)) void submit();
          }}
        >
          <FieldShell label="Email" htmlFor="invite-email">
            <TextInput id="invite-email" value={email} onChange={(v) => setEmail(v ?? "")} type="email" autoFocus placeholder="name@example.com" />
          </FieldShell>
          <FieldShell label="Role" htmlFor="invite-role" help={roles.find((r) => r.value === role)?.help}>
            <Select<string> id="invite-role" value={role} options={roles.map((r) => ({ value: r.value, label: r.label }))} onChange={setRole} data-invite-role="" />
          </FieldShell>
          {role !== "owner" && role !== "admin" && (
            <FieldShell label="Collections" help="The collections they may work in.">
              <CollectionAccess value={access} onChange={setAccess} />
            </FieldShell>
          )}
        </form>
      )}
    </Modal>
  );
}

function PeopleSection() {
  const s = useStore();
  const { value, error, reload } = useLoad<[{ users: User[]; seatLimit?: SeatUsage }, Invitation[]]>(() => Promise.all([people.list(), people.invitations().catch(() => [] as Invitation[])]));
  const [open, setOpen] = useState<User | null>(null);
  const [inviting, setInviting] = useState(false);
  const [revoking, setRevoking] = useState<Invitation | null>(null);
  if (error) return <p className="field-error">{error}</p>;
  if (!value) return <Loading />;
  const [{ users, seatLimit }, invitations] = value;
  const pending = invitations.filter((i) => i.status === "pending");
  const canInvite = s.allows("people.invite");
  return (
    <>
      <Section
        title="People"
        id="people"
        meta={<span className="num">{seatLimit?.maxUsers ? `${seatLimit.activeUsers} of ${seatLimit.maxUsers} seats` : users.length}</span>}
        actions={
          canInvite && (
            <Button kind="primary" icon="plus" onClick={() => setInviting(true)} data-invite="">
              Invite
            </Button>
          )
        }
      >
        <table className="htable people-table" data-people>
          <thead>
            <tr>
              <th scope="col">Person</th>
              <th scope="col">Role</th>
            </tr>
          </thead>
          <tbody>
            {users.map((u) => (
              <tr key={u.id} className={cx("clickable", u.status === "disabled" && "dim")} onClick={() => setOpen(u)} data-person-row={u.email}>
                <td>
                  <button type="button" className="row-open cell-2" aria-haspopup="dialog" data-person-open={u.email}>
                    <strong>
                      {u.displayName || u.email}
                      {u.id === s.user?.id && <span className="muted"> (you)</span>}
                    </strong>
                    <small className="muted">{u.email}</small>
                  </button>
                </td>
                <td>{u.status === "disabled" ? <Badge>Removed</Badge> : roleLabel(String(u.role))}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>
      <Section title="Invitations" id="invitations" meta={pending.length ? <span className="num">{pending.length}</span> : undefined}>
        {pending.length === 0 ? (
          <p className="muted set-empty">No pending invitations</p>
        ) : (
          <table className="htable" data-invitations>
            <tbody>
              {pending.map((i) => (
                <tr key={i.id} data-invitation={i.email}>
                  <td>
                    <span className="cell-2">
                      <strong>{i.email}</strong>
                      <small className="muted">{roleLabel(i.role)}</small>
                    </span>
                  </td>
                  <td className="hide-narrow muted">
                    Until <Time iso={i.expiresAt} date />
                  </td>
                  <td className="cell-end">
                    {canInvite && (
                      <Button kind="outline" onClick={() => setRevoking(i)} data-invitation-revoke={i.email}>
                        Revoke
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Section>
      {open && (
        <PersonDialog
          key={open.id}
          user={open}
          onClose={() => setOpen(null)}
          onChanged={() => {
            reload();
            // Closed meanwhile, it stays closed.
            void people.get(open.id).then((u) => setOpen((cur) => (cur?.id === u.id ? u : cur)), () => undefined);
          }}
        />
      )}
      {inviting && (
        <InviteDialog
          onClose={() => setInviting(false)}
          onDone={() => {
            setInviting(false);
            reload();
          }}
        />
      )}
      {revoking && (
        <Confirm
          title={`Revoke the invitation for ${revoking.email}?`}
          action="Revoke invitation"
          onClose={() => setRevoking(null)}
          onConfirm={async () => {
            try {
              await people.revoke(revoking.id);
              store.toast("Invitation revoked.", "success");
              reload();
            } catch (err) {
              if (!cancelled(err)) store.toast(errorText(err), "error");
            } finally {
              setRevoking(null);
            }
          }}
        >
          The link they were given stops working. You can invite them again.
        </Confirm>
      )}
    </>
  );
}

export function TeamSettings() {
  return (
    <>
      <OrganizationSection />
      <PeopleSection />
    </>
  );
}
