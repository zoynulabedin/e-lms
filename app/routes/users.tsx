import { data } from "react-router";
import { useLoaderData, useFetcher, Form, Link } from "react-router";
import type { LoaderFunctionArgs, ActionFunctionArgs } from "react-router";
import { MANUAL_ORDER_PREFIX } from "../utils/manual-order";
import { prisma } from "../utils/db.server";
import { requireAdmin, hashPassword, getCurrentSessionTokenHash, generateLicenseKey } from "../utils/auth.server";
import { revokedFields } from "../utils/license.server";
import { REVOKE_REASON, PLACEHOLDER_EMAIL } from "../utils/license";
import { describeRecord } from "../utils/organizations";
import { Modal } from "../components/Modal";
import { Notice } from "../components/Notice";
import {
  Search,
  ShieldCheck,
  ShieldOff,
  User,
  Briefcase,
  Ban,
  CheckCircle2,
  UserPlus,
  Eye,
  EyeOff,
  ChevronLeft,
  ChevronRight,
  Monitor,
  Smartphone,
  LogOut,
  Wifi,
  Clock,
  ChevronDown,
  ChevronUp,
  Pencil,
  Trash2,
  Building2,
} from "lucide-react";
import { useEffect, useState } from "react";

const PER_PAGE = 20;

const ROLES = ["ADMIN", "STUDENT", "CORPORATE"] as const;
type Role = (typeof ROLES)[number];
const isRole = (v: unknown): v is Role => ROLES.includes(v as Role);

// ── Helpers ───────────────────────────────────────────────────────────────────

function parseBrowser(ua: string): string {
  if (/Edg/i.test(ua)) return "Edge";
  if (/OPR|Opera/i.test(ua)) return "Opera";
  if (/Chrome/i.test(ua)) return "Chrome";
  if (/Firefox/i.test(ua)) return "Firefox";
  if (/Safari/i.test(ua)) return "Safari";
  return "Browser";
}

function parseOS(ua: string): string {
  if (/Windows/i.test(ua)) return "Windows";
  if (/Macintosh|Mac OS/i.test(ua)) return "macOS";
  if (/iPhone|iPad/i.test(ua)) return "iOS";
  if (/Android/i.test(ua)) return "Android";
  if (/Linux/i.test(ua)) return "Linux";
  return "Unknown OS";
}

function isMobile(ua: string): boolean {
  return /iPhone|iPad|Android|Mobile/i.test(ua);
}

function timeAgo(date: string | Date): string {
  const diff = Date.now() - new Date(date).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

// ── Loader ────────────────────────────────────────────────────────────────────

export async function loader({ request }: LoaderFunctionArgs) {
  await requireAdmin(request);
  const url = new URL(request.url);
  const q = (url.searchParams.get("q") || "").trim();
  // A hand-edited ?role=FOO or ?page=abc falls back to the default instead of
  // reaching Prisma as invalid input and turning into a 500.
  const rawRole = url.searchParams.get("role");
  const roleFilter: Role | "ALL" = isRole(rawRole) ? rawRole : "ALL";
  const rawPage = Number.parseInt(url.searchParams.get("page") || "1", 10);
  const requestedPage = Number.isFinite(rawPage) && rawPage >= 1 ? rawPage : 1;

  const where = {
    ...(q
      ? {
          OR: [
            { email: { contains: q, mode: "insensitive" as const } },
            { name: { contains: q, mode: "insensitive" as const } },
          ],
        }
      : {}),
    ...(roleFilter !== "ALL" ? { role: roleFilter } : {}),
  };

  // Counted first so the requested page can be clamped: deleting the last user
  // on the last page would otherwise leave the admin looking at an empty table.
  const total = await prisma.user.count({ where });
  const totalPages = Math.max(1, Math.ceil(total / PER_PAGE));
  const page = Math.min(requestedPage, totalPages);

  const [users, organizations] = await Promise.all([prisma.user.findMany({
    where,
    orderBy: { createdAt: "desc" },
    // Loader data is serialized into the page - never ship hashes or secrets.
    omit: { passwordHash: true, mfaSecret: true, mfaLastStep: true },
    include: {
      _count: { select: { licenses: true, progress: true } },
      organization: { select: { id: true, name: true, _count: { select: { managers: true } } } },
      sessions: {
        where: { isActive: true, expiresAt: { gt: new Date() } },
        orderBy: { lastActiveAt: "desc" },
        select: { id: true, ipAddress: true, userAgent: true, lastActiveAt: true, createdAt: true, deviceId: true },
      },
    },
    take: PER_PAGE,
    skip: (page - 1) * PER_PAGE,
  }),
  // What a corporate account can be linked to, in the Create and Edit dialogs.
  prisma.organization.findMany({
    orderBy: [{ name: "asc" }, { createdAt: "asc" }],
    select: { id: true, name: true, contactEmail: true, additionalContacts: true, shopifyCustomerId: true, createdAt: true },
  })]);

  return { users, organizations, q, roleFilter, page, totalPages, total };
}

// ── Action ────────────────────────────────────────────────────────────────────

/** A row left on screen after its account was deleted (another tab, another admin). */
const userNotFound = () => data({ error: "User not found." }, { status: 404 });

const noSuchOrganization = () => data({ error: "That organization no longer exists. Reload the page and choose again." }, { status: 400 });

/** The organization chosen in the Create or Edit dialog: null for none, undefined when it is gone. */
async function chosenOrganization(form: FormData) {
  const id = String(form.get("organizationId") || "");
  return id ? (await prisma.organization.findUnique({ where: { id }, select: { id: true, name: true } })) ?? undefined : null;
}

export async function action({ request }: ActionFunctionArgs) {
  const admin = await requireAdmin(request);
  const formData = await request.formData();
  const intent = formData.get("intent");
  const userId = String(formData.get("userId") || "");

  // One lookup for the guards below and for every intent that acts on this
  // account, so a userId that no longer exists gets a 404 instead of Prisma's
  // "record not found" 500.
  const target = userId
    ? await prisma.user.findUnique({
        where: { id: userId },
        select: { email: true, role: true, isBanned: true, isSuspended: true, organizationId: true, _count: { select: { sessions: true } } },
      })
    : null;

  // ── Self-lockout guards ───────────────────────────────────────────────────
  // An admin must not be able to remove their own access here, and the last
  // ADMIN account can never be demoted, suspended, banned or deleted -
  // otherwise nobody can get back into the panel without touching the DB.
  const targetsSelf = userId && userId === admin.id;
  const destructive = ["ban_user", "suspend_user", "delete_user", "revoke_all_sessions"].includes(String(intent));
  const demotes =
    (intent === "change_role" || intent === "edit_user") && formData.has("role") && formData.get("role") !== "ADMIN";
  if (targetsSelf && (destructive || demotes)) {
    return data({ error: "You cannot remove your own admin access from this page." }, { status: 400 });
  }
  if ((destructive || demotes) && target?.role === "ADMIN" && !target.isBanned && !target.isSuspended) {
    const adminCount = await prisma.user.count({ where: { role: "ADMIN", isBanned: false, isSuspended: false } });
    if (adminCount <= 1)
      return data({ error: "This is the last active admin account. Promote someone else first." }, { status: 400 });
  }

  if (intent === "create_user") {
    const name = String(formData.get("name") || "").trim();
    const email = String(formData.get("email") || "").trim().toLowerCase();
    const password = String(formData.get("password") || "");
    const role = formData.get("role") || "STUDENT";

    if (!name || !email || password.length < 8) {
      return data(
        { error: "Name, email, and a password of at least 8 characters are required." },
        { status: 400 },
      );
    }
    if (!isRole(role)) return data({ error: "Invalid role." }, { status: 400 });
    const organization = role === "CORPORATE" ? await chosenOrganization(formData) : null;
    if (organization === undefined) return noSuchOrganization();
    // Without one the account signs in to an empty learner page.
    if (role === "CORPORATE" && !organization) {
      return data({ error: "Choose the organization this person manages." }, { status: 400 });
    }
    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing) {
      return data({ error: "An account with this email already exists." }, { status: 409 });
    }
    const passwordHash = await hashPassword(password);
    try {
      await prisma.user.create({ data: { name, email, passwordHash, role, organizationId: organization?.id ?? null } });
    } catch (e: any) {
      if (e?.code === "P2002")
        return data({ error: "An account with this email already exists." }, { status: 409 });
      throw e;
    }
    return data({
      success: true,
      message: `User ${email} created.` + (organization ? ` They manage "${organization.name}".` : ""),
    });
  }

  if (intent === "change_role") {
    if (!target) return userNotFound();
    const role = formData.get("role");
    if (!isRole(role)) return data({ error: "Invalid role." }, { status: 400 });
    await prisma.user.update({ where: { id: userId }, data: { role } });
    return data({ success: true });
  }

  if (intent === "change_max_devices") {
    if (!target) return userNotFound();
    const n = Number.parseInt(String(formData.get("maxDevices") ?? ""), 10);
    if (!Number.isInteger(n) || n < 0 || n > 50)
      return data({ error: "Device limit must be a whole number from 0 (unlimited) to 50." }, { status: 400 });
    await prisma.user.update({ where: { id: userId }, data: { maxDevices: n } });
    // Lowering the limit takes effect now: keep the n most recently active
    // sessions, sign the rest out.
    if (n > 0) {
      const extra = await prisma.userSession.findMany({
        where: { userId, isActive: true },
        orderBy: { lastActiveAt: "desc" },
        skip: n,
        select: { id: true },
      });
      if (extra.length)
        await prisma.userSession.updateMany({
          where: { id: { in: extra.map((x) => x.id) } },
          data: { isActive: false },
        });
    }
    return data({ success: true });
  }

  if (intent === "revoke_session") {
    const sessionId = String(formData.get("sessionId") || "");
    await prisma.userSession.updateMany({ where: { id: sessionId }, data: { isActive: false } });
    return data({ success: true });
  }

  if (intent === "revoke_all_sessions") {
    await prisma.userSession.updateMany({ where: { userId }, data: { isActive: false } });
    return data({ success: true });
  }

  if (intent === "revoke_all") {
    if (!target) return userNotFound();
    // Only keys that are still live: one revoked earlier (say by a Shopify
    // refund) keeps the reason and date it was revoked with.
    const { count } = await prisma.license.updateMany({
      where: { userId, status: { not: "REVOKED" } },
      data: revokedFields(REVOKE_REASON.ADMIN),
    });
    if (count === 0) return data({ success: true, message: `${target.email} has no licenses left to revoke.` });
    console.warn(`[users] ${admin.email} revoked ${count} key(s) held by ${target.email}`);
    return data({
      success: true,
      message:
        `${count} license${count > 1 ? "s" : ""} revoked for ${target.email}. ` +
        "Keys can be restored one by one on the License Keys page.",
    });
  }

  // Lost authenticator AND recovery codes: after confirming who the person is
  // (outside the app), an admin turns two-step verification off for them and
  // ends their sessions. Their next sign-in asks to set it up again if it is
  // required (admins) - never on your own account, which needs a recovery code.
  if (intent === "reset_mfa") {
    if (!target) return userNotFound();
    if (targetsSelf) {
      return data({ error: "You can't reset your own two-step verification here. Use a recovery code, or ask another admin." }, { status: 400 });
    }
    await prisma.$transaction([
      prisma.user.update({ where: { id: userId }, data: { mfaSecret: null, mfaEnabledAt: null, mfaLastStep: null } }),
      prisma.mfaRecoveryCode.deleteMany({ where: { userId } }),
      prisma.userSession.updateMany({ where: { userId, isActive: true }, data: { isActive: false } }),
    ]);
    console.warn(`[users] ${admin.email} reset two-step verification for ${target.email}`);
    return data({
      success: true,
      message:
        `Two-step verification reset for ${target.email}; their sessions were ended.` +
        (target.role === "ADMIN" ? " They must set it up again at their next sign-in." : ""),
    });
  }

  if (intent === "ban_user") {
    if (!target) return userNotFound();
    const reason = (formData.get("reason") as string)?.trim() || null;
    await prisma.userSession.updateMany({ where: { userId }, data: { isActive: false } });
    await prisma.user.update({ where: { id: userId }, data: { isBanned: true, banReason: reason, isSuspended: false } });
    return data({ success: true });
  }

  if (intent === "suspend_user") {
    if (!target) return userNotFound();
    await prisma.userSession.updateMany({ where: { userId }, data: { isActive: false } });
    await prisma.user.update({ where: { id: userId }, data: { isSuspended: true } });
    return data({ success: true });
  }

  if (intent === "unban_user") {
    if (!target) return userNotFound();
    await prisma.user.update({ where: { id: userId }, data: { isBanned: false, isSuspended: false, banReason: null } });
    return data({ success: true });
  }

  if (intent === "edit_user") {
    if (!target) return userNotFound();
    const typedName = String(formData.get("name") || "").trim();
    const email = String(formData.get("email") || "").trim().toLowerCase();
    // Accounts opened for a manager have their address as the name.
    const name = typedName === target.email ? email : typedName;
    const password = String(formData.get("password") || "");
    const role = formData.get("role");

    if (!name || !email) {
      return data({ error: "Name and email are required." }, { status: 400 });
    }
    // Role is optional on edit; when present it must be valid (no silent
    // fallback to STUDENT).
    if (formData.has("role") && !isRole(role)) return data({ error: "Invalid role." }, { status: 400 });
    const conflict = await prisma.user.findFirst({ where: { email, NOT: { id: userId } } });
    if (conflict) return data({ error: "That email is already used by another account." }, { status: 409 });

    // Only sent for an account that manages, or can manage, an organization.
    const choosesOrganization = formData.has("organizationId");
    const organization = choosesOrganization ? await chosenOrganization(formData) : null;
    if (organization === undefined) return noSuchOrganization();
    const organizationId = choosesOrganization ? organization?.id ?? null : target.organizationId;

    const updateData: { name: string; email: string; organizationId?: string | null; role?: Role; passwordHash?: string } = { name, email };
    if (choosesOrganization) updateData.organizationId = organizationId;
    if (isRole(role)) updateData.role = role;
    if (password.length >= 8) {
      updateData.passwordHash = await hashPassword(password);
    } else if (password.length > 0) {
      return data({ error: "New password must be at least 8 characters." }, { status: 400 });
    }

    // Case-only edits are the same mailbox, so they don't count as a change.
    const emailChanged = email !== target.email.toLowerCase();
    // Editing their own account, the admin keeps the session making this
    // request (as on the student settings page). Ending it too would sign them
    // out, and with a typo in the new address nobody could get back in: the
    // old address no longer logs in and a reset link goes to the typo.
    const keep = targetsSelf ? getCurrentSessionTokenHash(request) : null;
    try {
      await prisma.$transaction([
        prisma.user.update({ where: { id: userId }, data: updateData }),
        // A password or email change ends every existing session for that
        // account - that is the whole point of resetting a compromised login.
        ...(updateData.passwordHash || emailChanged
          ? [
              prisma.userSession.updateMany({
                where: { userId, isActive: true, ...(keep ? { token: { not: keep } } : {}) },
                data: { isActive: false },
              }),
            ]
          : []),
        // A reset link already mailed to the old address must stop working:
        // that inbox is no longer the account's.
        ...(emailChanged ? [prisma.passwordReset.deleteMany({ where: { userId } })] : []),
      ]);
    } catch (e: any) {
      // The email was taken between the check above and this write.
      if (e?.code === "P2002")
        return data({ error: "That email is already used by another account." }, { status: 409 });
      if (e?.code === "P2025") return userNotFound();
      throw e;
    }
    // A manager who has never signed in waits for the set-password link, and
    // the one that went to the old address has just stopped working.
    const waiting = emailChanged && organizationId && !target._count.sessions;
    const linked = organizationId === target.organizationId ? ""
      : organization ? ` They now manage "${organization.name}".` : " They no longer manage an organization.";
    return data({
      success: true,
      message: `Saved changes to ${email}.` + linked + (waiting
        ? " No email was sent. To send them a new link to set their password, add this address again under Organizations › Manage › Edit Organization."
        : ""),
    });
  }

  if (intent === "delete_user") {
    if (!target) return userNotFound();
    // Unticked (the default), keys bought in Shopify go back to unused so the
    // buyer can redeem them again, e.g. to move the seat to someone else.
    // Ticked, they are revoked too - the way to really cut off an abuser,
    // since whoever holds a returned key can simply redeem it again.
    const revokeKeys = formData.get("revokeKeys") === "1";

    // All-or-nothing, and in this order: License -> User is ON DELETE SET NULL,
    // so every licence change has to land while the rows can still be found
    // by userId.
    const result = await prisma.$transaction(async (tx) => {
      // Lock the account row first. A redeem or login for this user running at
      // the same moment then either finishes before us (and its key is handled
      // below) or waits and fails on the deleted account - it cannot slip an
      // ACTIVE key in after the updates for SET NULL to orphan.
      const rows = await tx.$queryRaw<Array<{ email: string }>>`
        SELECT email FROM "User" WHERE id = ${userId} FOR UPDATE
      `;
      const email = rows[0]?.email;
      if (!email) return null;

      await tx.userSession.deleteMany({ where: { userId } });

      // An organization's seat is no longer reserved for them, whatever happens
      // to it below, and gets a new key: their old invitation link must not
      // take a seat that its manager sees as available.
      const seats = await tx.license.findMany({ where: { userId, assignedEmail: { not: null } }, select: { id: true } });
      for (const { id } of seats) {
        await tx.license.update({ where: { id }, data: { key: generateLicenseKey(), assignedEmail: null, invitedAt: null } });
      }

      const returned = revokeKeys
        ? 0
        : (
            await tx.license.updateMany({
              where: { userId, shopifyOrderId: { not: null }, NOT: { shopifyOrderId: { startsWith: MANUAL_ORDER_PREFIX } }, status: { not: "REVOKED" } },
              data: { status: "PENDING", userId: null, redeemedAt: null },
            })
          ).count;
      // Whatever else they still hold is revoked, with the reason on record.
      const { count: revoked } = await tx.license.updateMany({
        where: { userId, status: { not: "REVOKED" } },
        data: { ...revokedFields(REVOKE_REASON.USER_DELETED), userId: null },
      });
      // Keys revoked earlier keep their own reason; they only lose the holder.
      await tx.license.updateMany({ where: { userId }, data: { userId: null } });

      // Admin-generated keys carry this address because it redeemed them (or
      // they were made out to it) - personal data that goes with the account.
      // Only keys that were redeemed, though: an unredeemed one made out to
      // this address (say a bulk batch whose buyer hands the keys to staff)
      // keeps it, because that address is what keeps it out of "Delete Unused
      // Keys" until its holder redeems it. A redeemed key keeps redeemedAt, so
      // the placeholder can never make it look never issued. `in` +
      // insensitive compiles to an exact LOWER() match; `equals` + insensitive
      // is an ILIKE, where the "_" common in addresses would match any
      // character.
      await tx.license.updateMany({
        where: {
          OR: [{ shopifyOrderId: null }, { shopifyOrderId: { startsWith: MANUAL_ORDER_PREFIX } }],
          redeemedAt: { not: null },
          customerEmail: { in: [email], mode: "insensitive" },
        },
        data: { customerEmail: PLACEHOLDER_EMAIL },
      });

      await tx.user.delete({ where: { id: userId } });
      return { email, returned, revoked };
    });
    if (!result) return userNotFound();
    const organization = target.organizationId
      ? await prisma.organization.findUnique({
          where: { id: target.organizationId },
          select: { name: true, _count: { select: { managers: true } } },
        })
      : null;

    // There is no audit table in this app; a log line is the minimum record of
    // who deleted whom and where their keys went.
    console.warn(
      `[users] ${admin.email} deleted user ${result.email} ` +
        `(${result.returned} key(s) returned to unused, ${result.revoked} revoked)`,
    );

    const keys = [
      result.returned ? `${result.returned} Shopify key${result.returned > 1 ? "s" : ""} returned to unused` : "",
      result.revoked ? `${result.revoked} key${result.revoked > 1 ? "s" : ""} revoked` : "",
    ].filter(Boolean);
    return data({
      success: true,
      deleted: true,
      message: `User ${result.email} deleted.` + (keys.length ? ` ${keys.join(", ")}.` : "") +
        (organization && !organization._count.managers
          ? ` "${organization.name}" has no manager now, so nobody can sign in for it. Add one under Organizations › Manage › Edit Organization.`
          : ""),
    });
  }

  return null;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

const roleIcon: Record<string, React.ElementType> = {
  ADMIN: ShieldCheck,
  STUDENT: User,
  CORPORATE: Briefcase,
};
const roleColor: Record<string, string> = {
  ADMIN: "bg-purple-100 text-purple-800",
  STUDENT: "bg-blue-100 text-blue-800",
  CORPORATE: "bg-amber-100 text-amber-800",
};

type Organization = ReturnType<typeof useLoaderData<typeof loader>>["organizations"][number];

// ── Create / Edit User ────────────────────────────────────────────────────────

/** Without a user it makes a new account. */
function UserDialog({ user, organizations, onClose, fetcher }: {
  user?: any; organizations: Organization[]; onClose: () => void; fetcher: ReturnType<typeof useFetcher<typeof action>>;
}) {
  const [showPw, setShowPw] = useState(false);
  const [role, setRole] = useState<string>(user?.role ?? "STUDENT");
  const [email, setEmail] = useState("");
  const [chosenId, setChosenId] = useState<string | null>(null);
  // A new account for an organization's contact is most likely for that
  // organization; of two records with one contact, the one linked to Shopify.
  const address = email.trim().toLowerCase();
  const contactOf = address ? organizations.filter((o) => o.contactEmail === address || o.additionalContacts.includes(address)) : [];
  const suggested = contactOf.find((o) => o.shopifyCustomerId) ?? contactOf[0];
  const organizationId = chosenId ?? (user ? user.organization?.id : suggested?.id) ?? "";
  const result = fetcher.data as any;
  const busy = fetcher.state !== "idle";
  const label = "block text-sm font-medium text-gray-700";
  const input = "mt-1.5 w-full border border-gray-300 rounded-lg px-3 py-2 text-sm font-normal text-gray-900 focus:outline-none focus:border-brand-navy focus:ring-1 focus:ring-brand-navy";

  return (
    <Modal busy={busy} error={result?.error} onClose={onClose}
      title={user ? <><Pencil size={15} className="text-brand-navy" /> Edit User</> : <><UserPlus size={16} className="text-brand-navy" /> Create New User</>}>
      <fetcher.Form method="post" className="p-6 space-y-4">
        <input type="hidden" name="intent" value={user ? "edit_user" : "create_user"} />
        {user && <input type="hidden" name="userId" value={user.id} />}


        <label className={label}>
          Full Name <span className="text-red-600">*</span>
          <input name="name" type="text" required defaultValue={user?.name} placeholder="Jane Smith" className={input} />
        </label>

        <label className={label}>
          Email Address <span className="text-red-600">*</span>
          <input name="email" type="email" required defaultValue={user?.email} onChange={(e) => { if (!user) setEmail(e.target.value); }} placeholder="jane@example.com" className={input} />
        </label>

        <div>
          <label htmlFor="user-password" className={label}>
            {user ? <>New Password <span className="text-gray-500 font-normal">(leave blank to keep current)</span></>
              : <>Password <span className="text-red-600">*</span></>}
          </label>
          <div className="relative">
            <input id="user-password" name="password" type={showPw ? "text" : "password"} required={!user} minLength={8} autoComplete="new-password"
              placeholder="Min. 8 characters" className={`${input} pr-10`} />
            <button type="button" aria-label="Show password" aria-pressed={showPw} onClick={() => setShowPw((v) => !v)}
              className="absolute bottom-0 right-0 flex h-[38px] items-center px-2.5 text-gray-500 hover:text-gray-700">
              {showPw ? <EyeOff size={15} /> : <Eye size={15} />}
            </button>
          </div>
        </div>

        <label className={label}>
          Role
          <select name="role" value={role} onChange={(e) => setRole(e.target.value)} className={input}>
            <option value="STUDENT">Student</option>
            <option value="ADMIN">Admin</option>
            <option value="CORPORATE">Corporate</option>
          </select>
        </label>

        {(role === "CORPORATE" || user?.organization) && (
          <div>
            <label className={label}>
              Organization they manage {!user && <span className="text-red-600">*</span>}
              <select name="organizationId" required={!user} value={organizationId} onChange={(e) => setChosenId(e.target.value)}
                aria-describedby="organization-hint" className={input}>
                <option value="">{user ? "None" : "Choose an organization…"}</option>
                {organizations.map((o) => <option key={o.id} value={o.id}>{describeRecord(o)}</option>)}
              </select>
            </label>
            <p id="organization-hint" className="mt-1.5 text-xs text-gray-600">
              {!user && organizationId && organizationId === suggested?.id
                ? "Chosen because this email address is its contact. "
                : ""}
              They see this organization's licenses, learners and orders when they sign in.
            </p>
          </div>
        )}

        <div className="flex justify-end gap-3 pt-2 border-t border-gray-100">
          <button type="button" onClick={onClose} disabled={busy}
            className="px-4 py-2 text-sm font-medium text-gray-700 bg-white border border-gray-300 rounded-lg hover:bg-gray-50 disabled:opacity-60">
            Cancel
          </button>
          <button type="submit" disabled={busy}
            className="px-5 py-2 text-sm font-medium text-white bg-brand-navy rounded-lg hover:bg-brand-navy-dark disabled:opacity-60 shadow-sm">
            {user ? (busy ? "Saving…" : "Save Changes") : busy ? "Creating…" : "Create User"}
          </button>
        </div>
      </fetcher.Form>
    </Modal>
  );
}

// ── Sessions Panel ────────────────────────────────────────────────────────────

function SessionsPanel({ user, fetcher }: { user: any; fetcher: any }) {
  const sessions: any[] = user.sessions ?? [];

  if (sessions.length === 0) {
    return (
      <div className="px-6 py-4 text-xs text-gray-500 italic">No active sessions.</div>
    );
  }

  return (
    <div className="px-6 py-3 space-y-2">
      {sessions.map((session: any) => {
        const ua = session.userAgent || "";
        const browser = parseBrowser(ua);
        const os = parseOS(ua);
        const mobile = isMobile(ua);
        const DeviceIcon = mobile ? Smartphone : Monitor;

        return (
          <div key={session.id} className="flex items-center gap-3 bg-gray-50 border border-gray-100 rounded-lg px-3 py-2.5">
            <DeviceIcon size={16} className="text-gray-400 shrink-0" />
            <div className="flex-1 min-w-0">
              <p className="text-xs font-medium text-gray-800">{browser} on {os}</p>
              <div className="flex items-center gap-3 mt-0.5 flex-wrap">
                <span className="flex items-center gap-1 text-[11px] text-gray-500">
                  <Wifi size={10} /> {session.ipAddress || "Unknown IP"}
                </span>
                <span className="flex items-center gap-1 text-[11px] text-gray-500">
                  <Clock size={10} /> Last active {timeAgo(session.lastActiveAt)}
                </span>
              </div>
            </div>
            <fetcher.Form method="post">
              <input type="hidden" name="intent" value="revoke_session" />
              <input type="hidden" name="userId" value={user.id} />
              <input type="hidden" name="sessionId" value={session.id} />
              <button
                type="submit"
                title="Revoke this session"
                className="flex items-center gap-1 text-[11px] text-red-600 hover:text-red-700 hover:bg-red-50 border border-red-100 hover:border-red-200 px-2 py-1 rounded-md transition-colors shrink-0"
              >
                <LogOut size={11} /> Revoke
              </button>
            </fetcher.Form>
          </div>
        );
      })}

      {sessions.length > 1 && (
        <fetcher.Form method="post" className="pt-1">
          <input type="hidden" name="intent" value="revoke_all_sessions" />
          <input type="hidden" name="userId" value={user.id} />
          <button
            type="submit"
            onClick={(e) => { if (!confirm("Sign out this user from all devices?")) e.preventDefault(); }}
            className="text-xs text-red-600 hover:text-red-700 font-medium"
          >
            Revoke all sessions ({sessions.length})
          </button>
        </fetcher.Form>
      )}
    </div>
  );
}

// ── Delete User Dialog ────────────────────────────────────────────────────────

function DeleteUserDialog({
  user,
  onClose,
  onDone,
}: {
  user: any;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  // Its own fetcher, not the page's row fetcher: that one is shared by every
  // row form, so an earlier success would still be in its data when this
  // opens and the effect below would close the dialog straight away.
  const fetcher = useFetcher<typeof action>();
  const [revokeKeys, setRevokeKeys] = useState(false);
  const result = fetcher.data as any;
  const busy = fetcher.state !== "idle";

  // Close once the delete has gone through. An error keeps the dialog open so
  // it is read where it was caused.
  useEffect(() => {
    if (fetcher.state === "idle" && result?.deleted) {
      onDone(result.message ?? "User deleted.");
      onClose();
    }
  }, [fetcher.state, result, onClose, onDone]);


  const licenses: number = user._count?.licenses ?? 0;
  const courses: number = user._count?.progress ?? 0;
  const managed: { name: string; _count: { managers: number } } | null = user.organization ?? null;

  return (
    <Modal busy={busy} error={result?.error} onClose={onClose} title={<><Trash2 size={15} className="text-red-600" /> Delete User</>}>
      <fetcher.Form method="post" className="p-6 space-y-4">
        <input type="hidden" name="intent" value="delete_user" />
        <input type="hidden" name="userId" value={user.id} />


        <div className="rounded-lg bg-gray-50 border border-gray-200 px-4 py-3 text-sm">
          <p className="font-semibold text-gray-900">{user.name}</p>
          <p className="text-gray-500 text-xs mt-0.5">{user.email}</p>
          <p className="text-gray-500 text-xs mt-1">
            {licenses} license{licenses === 1 ? "" : "s"} · {courses} course{courses === 1 ? "" : "s"}
          </p>
        </div>

        <div className="rounded-lg bg-red-50 border border-red-200 text-red-800 px-4 py-3 text-sm space-y-1">
          <p className="font-semibold">This cannot be undone.</p>
          <p className="text-[13px]">
            Their progress, certificates and quiz attempts are deleted permanently, and they are
            signed out of every device.
          </p>
        </div>

        {managed && (
          <div className="rounded-lg bg-amber-50 border border-amber-200 text-amber-900 px-4 py-3 text-sm space-y-1">
            <p className="font-semibold">They manage "{managed.name}".</p>
            <p className="text-[13px]">
              {managed._count.managers > 1
                ? "Its other managers can still sign in. "
                : "Nobody else does, so nobody will be able to sign in for it until you add a manager. "}
              Its licenses, orders and learners stay as they are.
            </p>
          </div>
        )}

        <label className="flex items-start gap-3 rounded-lg border border-gray-200 px-4 py-3 cursor-pointer hover:bg-gray-50 transition-colors">
          <input
            type="checkbox"
            name="revokeKeys"
            value="1"
            checked={revokeKeys}
            onChange={(e) => setRevokeKeys(e.target.checked)}
            disabled={busy}
            className="mt-0.5 w-4 h-4 rounded border-gray-300 accent-red-600"
          />
          <span>
            <span className="block text-sm font-medium text-gray-900">Also revoke their keys bought in Shopify</span>
            <span className="block text-xs text-gray-500 mt-0.5">
              {revokeKeys
                ? "Their keys are revoked and cannot be redeemed again."
                : "Their Shopify keys go back to unused, so the buyer can redeem them again (for example to move a seat to someone else)."}
            </span>
          </span>
        </label>

        <p className="text-xs text-gray-500">
          Keys that did not come from Shopify (generated on the License Keys page) are revoked either way.
        </p>

        <div className="flex justify-end gap-3 pt-2 border-t border-gray-100">
          <button type="button" onClick={onClose} disabled={busy}
            className="px-4 py-2 text-sm font-medium text-gray-700 bg-white border border-gray-300 rounded-lg hover:bg-gray-50 disabled:opacity-60">
            Cancel
          </button>
          <button type="submit" disabled={busy}
            className="inline-flex items-center gap-2 px-5 py-2 text-sm font-medium text-white bg-red-600 rounded-lg hover:bg-red-700 disabled:opacity-60 shadow-sm">
            <Trash2 size={14} /> {busy ? "Deleting…" : "Delete User"}
          </button>
        </div>
      </fetcher.Form>
    </Modal>
  );
}

// ── Page ──────────────────────────────────────────────────────────────────────

export default function UsersPage() {
  const { users, organizations, q, roleFilter, page, totalPages, total } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  // Fresh fetcher per modal open: fetcher.data lingers after a success, which
  // used to auto-close the very next Create/Edit modal 300 ms after opening.
  const [createKey, setCreateKey] = useState(0);
  const [editKey, setEditKey] = useState(0);
  const createFetcher = useFetcher<typeof action>({ key: `create-user-${createKey}` });
  const editFetcher = useFetcher<typeof action>({ key: `edit-user-${editKey}` });
  const [showCreate, setShowCreate] = useState(false);
  const [editUser, setEditUser] = useState<any>(null);
  const [deleteUser, setDeleteUser] = useState<any>(null);
  /** Set by the delete dialog once it succeeded, so the page can confirm it after the dialog closed. */
  const [notice, setNotice] = useState<{ ok: string } | null>(null);
  const [expandedSessions, setExpandedSessions] = useState<Set<string>>(new Set());

  const createResult = createFetcher.data as any;
  const editResult = editFetcher.data as any;

  const openCreate = () => { setCreateKey((k) => k + 1); setShowCreate(true); };
  const openEdit = (u: any) => { setEditKey((k) => k + 1); setEditUser(u); };

  // Saved: the page says so. An error is read in the dialog, which stays open.
  useEffect(() => {
    if (createFetcher.state === "idle" && createResult?.success) setShowCreate(false);
  }, [createFetcher.state, createResult]);
  useEffect(() => {
    if (editFetcher.state === "idle" && editResult?.success) setEditUser(null);
  }, [editFetcher.state, editResult]);

  function toggleSessions(userId: string) {
    setExpandedSessions(prev => {
      const next = new Set(prev);
      next.has(userId) ? next.delete(userId) : next.add(userId);
      return next;
    });
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
        <div>
          <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight text-brand-navy">User Management</h1>
          <p className="text-sm text-gray-600 mt-0.5">{total} total users</p>
        </div>
        <button onClick={openCreate}
          className="flex items-center gap-2 bg-brand-navy text-white px-4 py-2 rounded-lg font-medium text-sm hover:bg-brand-navy-dark transition-colors shadow-sm">
          <UserPlus size={15} /> Create User
        </button>
      </div>

      <Notice results={[fetcher.data as any, notice, createResult?.success ? createResult : null, editResult?.success ? editResult : null]} />

      {/* Filters */}
      <Form method="get" className="flex flex-wrap gap-3 items-center bg-white border border-gray-200 rounded-lg px-4 py-3 shadow-sm">
        <div className="relative flex-1 min-w-[200px]">
          <Search size={14} className="absolute left-3 inset-y-0 my-auto text-gray-400" />
          <input name="q" defaultValue={q} type="text" aria-label="Search users" placeholder="Search name or email…"
            className="w-full pl-8 pr-3 py-1.5 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-brand-navy focus:border-transparent" />
        </div>
        <select name="role" aria-label="Role" defaultValue={roleFilter}
          className="text-sm border border-gray-300 rounded-md shadow-sm focus:border-brand-navy py-1.5 pl-3 pr-8">
          <option value="ALL">All Roles</option>
          <option value="ADMIN">Admin</option>
          <option value="STUDENT">Student</option>
          <option value="CORPORATE">Corporate</option>
        </select>
        <button type="submit" className="bg-brand-navy text-white px-4 py-1.5 rounded-md text-sm font-medium hover:bg-brand-navy-dark transition-colors">
          Search
        </button>
      </Form>

      {/* Table */}
      <div className="bg-white shadow-sm border border-gray-200 rounded-lg overflow-hidden">
        <div className="overflow-x-auto">
          <table className="min-w-full divide-y divide-gray-200 [&_td]:px-2 [&_th]:px-2 min-[1400px]:[&_td]:px-3 min-[1400px]:[&_th]:px-3 [&_:is(td,th):first-child]:pl-4">
            <thead className="bg-gray-50">
              <tr>
                {["User", "Role", "Status", "Devices", "Device Limit", "Licenses", "Courses", "Joined", "Actions"].map(h => (
                  <th key={h} scope="col" className="px-5 py-3 text-left text-xs font-semibold text-gray-500 uppercase tracking-wider">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="bg-white divide-y divide-gray-200 text-sm">
              {users.length === 0 ? (
                <tr>
                  <td colSpan={9} className="px-6 py-10 text-center text-gray-500">No users found.</td>
                </tr>
              ) : (
                users.map((user: any) => {
                  const RoleIcon = roleIcon[user.role] || User;
                  const activeSessions: any[] = user.sessions ?? [];
                  const activeCount = activeSessions.length;
                  const maxDevices = user.maxDevices ?? 2;
                  const isExpanded = expandedSessions.has(user.id);
                  const atLimit = maxDevices > 0 && activeCount >= maxDevices;

                  return (
                    <>
                      <tr key={user.id} className={`hover:bg-gray-50 ${user.isBanned || user.isSuspended ? "opacity-60" : ""}`}>
                        {/* User */}
                        <td className="px-5 py-3 whitespace-nowrap">
                          <div className="flex items-center gap-3">
                            <div className="w-8 h-8 rounded-full bg-brand-navy/10 text-brand-navy flex items-center justify-center font-bold text-sm shrink-0">
                              {user.name.charAt(0).toUpperCase()}
                            </div>
                            <div>
                              <p className="font-medium text-gray-900">{user.name}</p>
                              <p className="text-gray-500 text-xs">{user.email}</p>
                            </div>
                          </div>
                        </td>

                        {/* Role */}
                        <td className="px-5 py-3 whitespace-nowrap">
                          <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium ${roleColor[user.role]}`}>
                            <RoleIcon size={11} /> {user.role}
                          </span>
                          {user.mfaEnabledAt && (
                            <span title="Two-step verification on" className="ml-1 inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-green-100 text-green-800">
                              <ShieldCheck size={10} /> 2-step
                            </span>
                          )}
                          {user.organization ? (
                            <Link to={`/organizations?id=${encodeURIComponent(user.organization.id)}`} aria-label={`${user.email} manages ${user.organization.name}`}
                              className="mt-1 flex w-max max-w-32 items-start gap-1 whitespace-normal text-xs text-brand-navy hover:underline">
                              <Building2 size={12} className="mt-0.5 shrink-0" /> <span className="min-w-0 break-words">{user.organization.name}</span>
                            </Link>
                          ) : user.role === "CORPORATE" && (
                            <button type="button" onClick={() => openEdit(user)} aria-label={`Link ${user.email} to an organization`}
                              className="mt-1 flex w-max max-w-32 items-start gap-1 whitespace-normal text-left text-xs font-medium text-amber-800 underline">
                              <Building2 size={12} className="mt-0.5 shrink-0" /> No organization yet
                            </button>
                          )}
                        </td>

                        {/* Status */}
                        <td className="px-5 py-3 whitespace-nowrap">
                          {user.isBanned ? (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-semibold bg-red-100 text-red-700">
                              <Ban size={10} /> Banned
                            </span>
                          ) : user.isSuspended ? (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-semibold bg-amber-100 text-amber-700">
                              Suspended
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-semibold bg-green-100 text-green-800">
                              <CheckCircle2 size={10} /> Active
                            </span>
                          )}
                        </td>

                        {/* Active Devices */}
                        <td className="px-5 py-3 whitespace-nowrap">
                          <button
                            type="button"
                            aria-expanded={isExpanded}
                            onClick={() => toggleSessions(user.id)}
                            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium border transition-colors ${
                              activeCount === 0
                                ? "text-gray-500 border-gray-200 hover:bg-gray-50"
                                : atLimit
                                ? "text-red-600 bg-red-50 border-red-200 hover:bg-red-100"
                                : "text-blue-600 bg-blue-50 border-blue-200 hover:bg-blue-100"
                            }`}
                          >
                            <Monitor size={11} />
                            {activeCount} active
                            {isExpanded ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
                          </button>
                        </td>

                        {/* Device Limit */}
                        <td className="px-5 py-3 whitespace-nowrap">
                          <fetcher.Form method="post" className="flex items-center gap-2">
                            <input type="hidden" name="intent" value="change_max_devices" />
                            <input type="hidden" name="userId" value={user.id} />
                            <input
                              type="number"
                              name="maxDevices"
                              defaultValue={maxDevices}
                              min={0}
                              aria-label={`Device limit of ${user.email}`}
                              title="0 = unlimited"
                              className="w-16 text-sm border border-gray-300 rounded shadow-sm focus:border-brand-navy py-1 px-2 text-center"
                              onBlur={(e) => { if (e.target.value !== String(maxDevices)) fetcher.submit(e.target.form!); }}
                              onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); e.currentTarget.blur(); } }}
                            />
                          </fetcher.Form>
                        </td>

                        {/* Licenses / Courses / Joined */}
                        <td className="px-5 py-3 whitespace-nowrap">
                          <Link
                            to={`/licenses?q=${encodeURIComponent(user.email)}`}
                            title="Show these keys on the License Keys page"
                            className="text-brand-navy hover:underline font-medium"
                          >
                            {user._count.licenses}
                          </Link>
                        </td>
                        <td className="px-5 py-3 whitespace-nowrap text-gray-700">{user._count.progress}</td>
                        <td className="px-5 py-3 whitespace-nowrap text-gray-500 text-xs">{new Date(user.createdAt).toLocaleDateString("en-US", { timeZone: "UTC" })}</td>

                        {/* Actions */}
                        <td className="px-5 py-3 whitespace-nowrap">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            {/* Role */}
                            <fetcher.Form method="post">
                              <input type="hidden" name="intent" value="change_role" />
                              <input type="hidden" name="userId" value={user.id} />
                              <select name="role" aria-label={`Role of ${user.email}`} defaultValue={user.role}
                                onChange={(e) => fetcher.submit(e.target.form!)}
                                className="text-xs border border-gray-300 rounded shadow-sm focus:border-brand-navy py-1 pl-2 pr-6">
                                <option value="ADMIN">Admin</option>
                                <option value="STUDENT">Student</option>
                                <option value="CORPORATE">Corporate</option>
                              </select>
                            </fetcher.Form>

                            {/* Suspend / Restore */}
                            {user.isBanned || user.isSuspended ? (
                              <fetcher.Form method="post">
                                <input type="hidden" name="intent" value="unban_user" />
                                <input type="hidden" name="userId" value={user.id} />
                                <button type="submit" className="text-xs text-green-800 border border-green-200 hover:bg-green-50 px-2 py-1 rounded transition-colors">
                                  Restore
                                </button>
                              </fetcher.Form>
                            ) : (
                              <fetcher.Form method="post" onSubmit={e => { if (!confirm(`Suspend ${user.name}?`)) e.preventDefault(); }}>
                                <input type="hidden" name="intent" value="suspend_user" />
                                <input type="hidden" name="userId" value={user.id} />
                                <button type="submit" className="text-xs text-amber-700 border border-amber-200 hover:bg-amber-50 px-2 py-1 rounded transition-colors">
                                  Suspend
                                </button>
                              </fetcher.Form>
                            )}

                            {/* Reset two-step verification (lost phone + recovery codes) */}
                            {user.mfaEnabledAt && (
                              <fetcher.Form method="post" onSubmit={e => {
                                if (!confirm(`Reset two-step verification for ${user.email}? Only do this after confirming who they are. They are signed out everywhere${user.role === "ADMIN" ? " and must set it up again" : ""}.`))
                                  e.preventDefault();
                              }}>
                                <input type="hidden" name="intent" value="reset_mfa" />
                                <input type="hidden" name="userId" value={user.id} />
                                <button type="submit" title="Reset two-step verification" className="text-amber-700 hover:text-amber-800 p-1.5 rounded hover:bg-amber-50 transition-colors">
                                  <ShieldOff size={13} />
                                </button>
                              </fetcher.Form>
                            )}

                            {/* Revoke all licenses */}
                            <fetcher.Form method="post" onSubmit={e => {
                              if (!confirm(`Revoke all of ${user.name}'s licenses? They lose access to those courses right away. Keys can be restored one by one on the License Keys page.`))
                                e.preventDefault();
                            }}>
                              <input type="hidden" name="intent" value="revoke_all" />
                              <input type="hidden" name="userId" value={user.id} />
                              <button type="submit" title="Revoke all licenses" className="text-red-600 hover:text-red-700 p-1.5 rounded hover:bg-red-50 transition-colors">
                                <Ban size={13} />
                              </button>
                            </fetcher.Form>

                            {/* Edit */}
                            <button
                              type="button"
                              title="Edit user"
                              onClick={() => openEdit(user)}
                              className="text-gray-500 hover:text-brand-navy p-1.5 rounded hover:bg-green-50 transition-colors"
                            >
                              <Pencil size={13} />
                            </button>

                            {/* Delete */}
                            <button
                              type="button"
                              title="Delete user"
                              onClick={() => setDeleteUser(user)}
                              className="text-gray-500 hover:text-red-600 p-1.5 rounded hover:bg-red-50 transition-colors"
                            >
                              <Trash2 size={13} />
                            </button>
                          </div>
                        </td>
                      </tr>

                      {/* Sessions panel — expands inline below the user row */}
                      {isExpanded && (
                        <tr key={`${user.id}-sessions`}>
                          <td colSpan={9} className="bg-blue-50/40 border-t border-blue-100">
                            <SessionsPanel user={user} fetcher={fetcher} />
                          </td>
                        </tr>
                      )}
                    </>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination */}
        {totalPages > 1 && (
          <div className="px-5 py-3 border-t border-gray-100 flex items-center justify-between bg-gray-50/50">
            <p className="text-xs text-gray-500">Page {page} of {totalPages} — {total} users</p>
            <div className="flex items-center gap-1">
              <Form method="get">
                <input type="hidden" name="q" value={q} />
                <input type="hidden" name="role" value={roleFilter} />
                <input type="hidden" name="page" value={String(page - 1)} />
                <button type="submit" aria-label="Previous page" disabled={page <= 1}
                  className="p-1.5 rounded border border-gray-200 text-gray-500 hover:bg-white disabled:opacity-40 disabled:cursor-not-allowed">
                  <ChevronLeft size={15} />
                </button>
              </Form>
              <span className="px-2 text-sm font-medium text-gray-700">{page}</span>
              <Form method="get">
                <input type="hidden" name="q" value={q} />
                <input type="hidden" name="role" value={roleFilter} />
                <input type="hidden" name="page" value={String(page + 1)} />
                <button type="submit" aria-label="Next page" disabled={page >= totalPages}
                  className="p-1.5 rounded border border-gray-200 text-gray-500 hover:bg-white disabled:opacity-40 disabled:cursor-not-allowed">
                  <ChevronRight size={15} />
                </button>
              </Form>
            </div>
          </div>
        )}
      </div>

      {showCreate && <UserDialog organizations={organizations} onClose={() => setShowCreate(false)} fetcher={createFetcher} />}
      {editUser && <UserDialog user={editUser} organizations={organizations} onClose={() => setEditUser(null)} fetcher={editFetcher} />}
      {deleteUser && <DeleteUserDialog user={deleteUser} onClose={() => setDeleteUser(null)} onDone={(ok) => setNotice({ ok })} />}
    </div>
  );
}
