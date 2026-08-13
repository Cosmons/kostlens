import { useCallback, useEffect, useState } from "react";
import {
  BookOpen,
  ChartColumn,
  FlaskConical,
  LayoutDashboard,
  LifeBuoy,
  LogOut,
  Menu,
  Plus,
  ScrollText,
  Settings,
  Shield,
  Users,
  X,
} from "lucide-react";
import {
  NavLink,
  Outlet,
  useLocation,
  useNavigate,
  useParams,
  useSearchParams,
} from "react-router-dom";
import { PLANS, type PlanId } from "@kostlens/shared";
import { authClient } from "../lib/auth.js";
import { ApiError, api } from "../lib/api.js";
import { isMonth, monthLabel, shiftMonth } from "../lib/month.js";
import { useToast } from "./Toast.js";
import { Wordmark } from "./Wordmark.js";
import { PromptDialog, usePrompt } from "./Prompt.js";
import type { Project } from "../App.js";

/**
 * "42s ago", "3m ago", "2h ago". Never "0s", because a screen that just loaded
 * saying "0s ago" reads as a stopped clock rather than as a fresh number.
 */
function sinceLabel(at: number): string {
  const secs = Math.max(1, Math.round((Date.now() - at) / 1000));
  if (secs < 60) return `${secs}s ago`;
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  return `${Math.round(mins / 60)}h ago`;
}

export interface ShellContext {
  /** Null while the project is still loading. */
  organizationId: string | null;
  month: string;
  projectId: string;
  /**
   * Called by a screen the moment its data lands, so the header can say how old
   * what you are reading is.
   *
   * That sentence is the part that was missing, and it matters more than either
   * way of refreshing. A number with no timestamp is unreadable in the only way
   * that counts: you cannot tell $44.03 from three hours ago apart from $44.03
   * from now, and in a cost product those are different facts.
   */
  reportLoaded: () => void;
  /** Empty while loading. Used where the screen needs to NAME the project. */
  projectName: string;
  /**
   * Can destroy things in this project: revoke a key, remove a connection, touch a
   * rate. It only hides buttons: the API is what actually refuses.
   *
   * `false` while loading, on purpose: showing the button and hiding it half a second
   * later flickers, and worse, gives time to click what you cannot do.
   */
  canManage: boolean;
  /**
   * Can delete THIS project. Owner or admin, and nothing else: the last-project guard
   * is gone, because onboarding now reuses the organization that already exists, so
   * deleting the only project is the normal way to start clean and the company stays
   * standing (see the DELETE route in the API).
   */
  canDeleteProject: boolean;
  /**
   * The organization's plan, or null while it loads and when the call fails.
   *
   * NULL MEANS "DO NOT KNOW", never "free". A screen that hides a paid feature
   * on a null would blink it away for every paying customer for as long as the
   * billing call takes. Anything reading this must fail open.
   */
  plan: PlanId | null;
}

export function Shell() {
  const { projectId = "" } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const path = location.pathname;
  const title = path.endsWith("/requests")
    ? "Requests"
    : path.endsWith("/settings")
      ? "Settings"
      : path.endsWith("/costs")
        ? "Costs"
        : path.endsWith("/simulator")
          ? "Simulator"
          : path.endsWith("/customers")
            ? "Customers"
            : path.endsWith("/account")
              ? "Account"
              : path.endsWith("/admin")
                ? "Admin"
                : "Overview";
  // One line telling you what this screen answers. A bare title makes
  // someone guess what "Simulator" or "Requests" is for on first visit.
  const subtitle: Record<string, string> = {
    Overview: "Where the money went this month, and what the invoice will say",
    Costs: "Spend broken down by model, provider, feature and day",
    Simulator: "What this month would have cost on a different model",
    Customers: "Cost per end user, so you can see who you lose money on",
    Requests: "Every tracked call, with tokens, latency and status",
    Settings: "API keys, provider connections, budgets, alerts and your team",
    Account: "Your profile, credentials and active sessions",
    // It used to say "and the price catalog", which is not on this screen: the catalog
    // maintains itself through the daily sync and what appears here is the ALARM
    // (unpriced models), only when there is one. A subtitle promising a section that
    // is not there makes people hunt for something that does not exist.
    Admin: "Platform health, plan mix and price alarms",
  };
  const session = authClient.useSession();
  const toast = useToast();
  const { prompt, request: promptRequest, close: closePrompt } = usePrompt();
  const currentMonth = new Date().toISOString().slice(0, 7);
  /**
   * The month lives in the URL, not in component state.
   *
   * It used to be a `useState`, and that made every screen unshareable: you
   * would open March, send the link to whoever asked, and they would land on
   * the current month looking at different numbers while both of you believed
   * you were reading the same page. Reloading the tab lost it too, and so did
   * the browser's back button, which is the one control everyone trusts.
   *
   * A malformed `?month=` (a hand-typed URL, a truncated paste) falls back to
   * the current month rather than rendering an empty screen for 0000-13, and a
   * future month is clamped for the same reason the forward arrow is disabled.
   */
  const [searchParams, setSearchParams] = useSearchParams();
  const monthParam = searchParams.get("month") ?? "";
  const month = isMonth(monthParam) && monthParam <= currentMonth ? monthParam : currentMonth;
  const setMonth = (next: string) => {
    const params = new URLSearchParams(searchParams);
    // The current month is the default, so it stays OUT of the URL: a bare
    // /p/abc/costs must keep meaning "this month" forever, and a link with
    // ?month=2026-07 in it would silently rot into the past.
    if (next === currentMonth) params.delete("month");
    else params.set("month", next);
    // replace, not push: clicking the arrow four times must not put four
    // entries in the history for one back button to walk through.
    setSearchParams(params, { replace: true });
  };
  /**
   * Freshness, shared by every screen under this shell.
   *
   * `loadedAt` is what the screens report back, and it lives here rather than in
   * each page so the header reads the same everywhere.
   *
   * There is no manual refresh. Refetching happens when the tab comes back to
   * the front (see useRefreshOnFocus, which also records why polling is wrong
   * for this data), and the browser's own reload covers everything else. What
   * this timestamp does is the part neither of those can: it says how old the
   * figure on screen is, and without it $44.03 from three hours ago and $44.03
   * from now are drawn identically.
   */
  const [loadedAt, setLoadedAt] = useState<number | null>(null);
  const reportLoaded = useCallback(() => setLoadedAt(Date.now()), []);
  // Re-renders the label so "updated 42s ago" keeps being true. 15s, because a
  // clock that only moves when something else happens is worse than none.
  const [, setTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setTick((n) => n + 1), 15_000);
    return () => clearInterval(id);
  }, []);
  // A screen change means the previous screen's timestamp describes nothing.
  useEffect(() => setLoadedAt(null), [path, month]);

  // Closes on navigation: tapping a destination inside the drawer must not
  // leave the drawer covering the screen you just asked for.
  const [menuOpen, setMenuOpen] = useState(false);
  useEffect(() => setMenuOpen(false), [path]);

  const [project, setProject] = useState<Project | null>(null);
  // The whole list, not just the open project. Without it there is no way to switch
  // projects, and whoever accepts an invitation belongs to TWO organizations and could
  // only see the first of them.
  const [projects, setProjects] = useState<Project[]>([]);
  const [isAdmin, setIsAdmin] = useState(false);

  useEffect(() => {
    document.title = `${title} · KostLens`;
  }, [title]);

  useEffect(() => {
    let alive = true;
    api<{ projects: Project[] }>("/v1/projects")
      .then(({ projects }) => {
        if (!alive) return;
        const found = projects.find((p) => p.id === projectId);
        // A bookmark to a deleted (or someone else's) project used to leave the
        // sidebar on "..." forever while every child screen errored out. Send the
        // user back to the entry router, which picks their first real project.
        if (!found) {
          navigate("/", { replace: true });
          return;
        }
        setProject(found);
        setProjects(projects);
      })
      /**
       * A failure here does NOT mean "sign in".
       *
       * It was `.catch(() => navigate("/login"))`, the same mistake as in the root
       * router: the ~10s while the API restarts during a deploy return 502, and anyone
       * with the dashboard open ended up on the login screen with their session intact
       * in the database. A genuine 401 is already handled inside `api()`.
       *
       * The sidebar keeps the project that was already loaded; if there was none, it
       * stays in the loading state, which is honest: the next navigation tries again.
       */
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [projectId, navigate]);

  useEffect(() => {
    api<{ isAdmin: boolean }>("/v1/me")
      .then(({ isAdmin }) => setIsAdmin(isAdmin))
      .catch(() => setIsAdmin(false));
  }, []);

  /**
   * The organization's REAL plan.
   *
   * The sidebar footer used to say "Free plan" with the cap hard-coded and a meter
   * pinned at 0%. Which means anyone who subscribed to Pro would keep seeing "Free"
   * forever and, the minute after paying, would look at the screen thinking the
   * payment had not worked. A lie that is cheap to write and expensive to discover.
   */
  const organizationId = project?.organizationId ?? null;
  const [plan, setPlan] = useState<PlanId | null>(null);
  useEffect(() => {
    if (!organizationId) return;
    let alive = true;
    api<{ plan: PlanId }>(`/v1/orgs/${organizationId}/billing`)
      .then((b) => alive && setPlan(b.plan))
      .catch(() => alive && setPlan(null));
    return () => {
      alive = false;
    };
  }, [organizationId]);

  const initial = (session.data?.user.name ?? "?").trim().charAt(0).toUpperCase() || "?";

  async function signOut() {
    // Navigate either way: a network failure must not trap someone in a
    // session they are trying to leave, and the cookie is httpOnly so the
    // login screen re-checks it anyway.
    try {
      await authClient.signOut();
    } finally {
      /**
       * A FULL page load, and not react-router's navigate. Signing out looked
       * like the person had pressed F5: the screen reached the login form and
       * then reloaded it a second time.
       *
       * The cause is a race, which is why it did not happen every time. This
       * screen has three requests in the air on mount (projects, /me, billing).
       * Signing out clears the cookie under them, they come back 401, and the
       * 401 handler in api() does its own window.location redirect. So there
       * were two navigations: the soft one from here, then a hard one from
       * whichever request lost.
       *
       * One hard navigation ends the race by leaving no client left to race,
       * and it is the right thing here for a second reason: it throws away
       * every piece of the previous person's state held in memory, which on a
       * shared machine is the whole point of the button.
       *
       * `replace` and not `assign`: pressing Back after signing out must not
       * return to the dashboard shell.
       */
      window.location.replace("/login");
    }
  }

  /**
   * Projects grouped by organization.
   *
   * The grouping only appears with more than one: for someone with a single company,
   * repeating its name above every project is noise. With two it stops being
   * decoration: "prod-app" on its own does not say which account it belongs to, and
   * the choice decides which numbers and which billing the next screen shows.
   */
  // The key is the organization's ID, and the name is only the label.
  //
  // It used to group by NAME, and nothing stops two companies sharing one: "Acme"
  // exists by the hundred. Two identically named organizations fell into the same
  // group and the person saw projects from different accounts under a single title,
  // with no way to tell which was which. Unlike a project name, banning it is not an
  // option here: real companies repeat names, and what is wrong is the grouping key.
  const byOrg = new Map<string, { label: string; slug: string; list: Project[] }>();
  for (const p of projects) {
    const key = p.organizationId ?? "none";
    const group = byOrg.get(key);
    if (group) group.list.push(p);
    else
      byOrg.set(key, {
        label: p.organizationName ?? "Other",
        slug: p.organizationSlug ?? "",
        list: [p],
      });
  }
  const manyOrgs = byOrg.size > 1;

  // Two organizations with the SAME name become two groups with the same title, and
  // the person has to guess which account they are about to touch. Only in that case
  // does the unique slug appear beside the name. Always showing it would be noise for
  // anyone with a single company, which is almost everyone.
  const repeated = new Set(
    [...byOrg.values()]
      .map((g) => g.label)
      .filter((label, i, all) => all.indexOf(label) !== i),
  );
  const orgLabel = (g: { label: string; slug: string }) =>
    repeated.has(g.label) && g.slug ? `${g.label} · ${g.slug}` : g.label;
  // Switching project keeps the screen: someone comparing costs across two projects
  // wants the same report on the other side, not a trip back to the Overview.
  const suffix = path.startsWith(`/p/${projectId}`) ? path.slice(`/p/${projectId}`.length) : "";

  /**
   * Creating a second project.
   *
   * Until now only the first existed, made during onboarding: there was no path to a
   * second one. That is a hole in the product, not in the screen: the paid plans sell
   * separating spend BY PROJECT (prod and staging, two apps, two agency clients), and
   * the account had only one place to put everything.
   *
   * It is born in the OPEN project's organization. That is the one choice that needs
   * no further question: someone in two companies creates it where they are looking,
   * which is where they want it, and switches with the selector if they got it wrong.
   */
  const [creating, setCreating] = useState(false);
  async function createProject() {
    const answer = await prompt({
      title: "New project",
      body: "A project is one app's AI spend, kept separate from the others: production and staging, or two products, or two clients.",
      placeholder: "prod-app",
      action: "Create project",
    });
    const name = answer?.text;
    if (!name || !organizationId) return;
    setCreating(true);
    try {
      const { project: fresh } = await api<{ project: Project }>("/v1/projects", {
        method: "POST",
        body: JSON.stringify({ name, organizationId }),
      });
      // Refresh the list before navigating: without this the selector would open
      // without the option the person just created, inside the project they just
      // created.
      setProjects((prev) => [...prev, fresh]);
      navigate(`/p/${fresh.id}`);
    } catch (e) {
      /**
       * This used to swallow the error, with a comment claiming the only thing
       * that could fail here was the network. It was wrong, and it hid the one
       * message this button exists to deliver: on Free the API answers 402 with
       * "The Free plan includes 1 project. Upgrade to add more." Someone on the
       * free plan clicked +, typed a name, and watched the dialog close with
       * nothing created and nothing said. Silence reads as a broken product,
       * never as a limit, so the plan stopped selling itself at the exact moment
       * the person asked for the thing the plan is for.
       *
       * The duplicate-name 409 was invisible the same way.
       */
      toast.error(e instanceof ApiError ? e.message : "Couldn't create the project. Try again.");
    } finally {
      setCreating(false);
    }
  }

  return (
    <div className="shell">
      <PromptDialog request={promptRequest} onClose={closePrompt} />
      {/* Skip the navigation.

          The sidebar holds the project selector and up to eight links, and they come
          BEFORE the content in document order. Without this shortcut, anyone
          navigating by keyboard crosses the whole list on every screen change to reach
          the numbers, which is what they came for. It stays invisible until it takes
          focus, so it costs nothing visually. */}
      <a className="skip" href="#content">
        Skip to content
      </a>
      <aside className="side" data-open={menuOpen ? "true" : "false"}>
        <div className="side-top">
          <Wordmark />
          {/* Mobile only. On a phone the full sidebar was 400px of header before
              any number appeared, so everything below the project selector
              collapses behind this. `aria-expanded` is what tells a screen
              reader the difference, since the glyph alone says nothing. */}
          <button
            type="button"
            className="side-toggle"
            aria-expanded={menuOpen}
            aria-controls="side-panel"
            aria-label={menuOpen ? "Close menu" : "Open menu"}
            onClick={() => setMenuOpen((open) => !open)}
          >
            {menuOpen ? <X size={18} strokeWidth={1.75} aria-hidden /> : <Menu size={18} strokeWidth={1.75} aria-hidden />}
          </button>
        </div>
        {/* The "+" lives next to the project name because that is where people look
            for "another project", not buried in Settings under eight cards. */}
        <div className="proj-row">
          {projects.length > 1 ? (
            <select
              className="proj-switch"
              aria-label="Project"
              value={projectId}
              onChange={(e) => navigate(`/p/${e.target.value}${suffix}`)}
            >
              {[...byOrg].map(([orgId, group]) =>
                manyOrgs ? (
                  <optgroup key={orgId} label={orgLabel(group)}>
                    {group.list.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </optgroup>
                ) : (
                  group.list.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))
                ),
              )}
            </select>
          ) : (
            <div className="proj" title={project?.name}>
              {project?.name ?? "..."}
            </div>
          )}
          <button
            type="button"
            className="proj-new"
            title="New project"
            aria-label="New project"
            disabled={creating || !organizationId}
            onClick={() => void createProject()}
          >
            <Plus size={15} strokeWidth={2} aria-hidden />
          </button>
        </div>
        {/* Everything below the project selector is what collapses on a phone.
            On desktop it is a plain flex column, so `margin-top: auto` on
            .side-aux still pushes help and the plan card to the bottom. */}
        <div className="side-panel" id="side-panel">
        <nav className="nav" aria-label="Main">
          <NavLink to={`/p/${projectId}`} end className={({ isActive }) => (isActive ? "on" : "")}>
            <LayoutDashboard size={15} strokeWidth={1.75} aria-hidden />
            Overview
          </NavLink>
          <NavLink to={`/p/${projectId}/costs`} className={({ isActive }) => (isActive ? "on" : "")}>
            <ChartColumn size={15} strokeWidth={1.75} aria-hidden />
            Costs
          </NavLink>
          <NavLink
            to={`/p/${projectId}/simulator`}
            className={({ isActive }) => (isActive ? "on" : "")}
          >
            <FlaskConical size={15} strokeWidth={1.75} aria-hidden />
            Simulator
          </NavLink>
          <NavLink
            to={`/p/${projectId}/customers`}
            className={({ isActive }) => (isActive ? "on" : "")}
          >
            <Users size={15} strokeWidth={1.75} aria-hidden />
            Customers
          </NavLink>
          <NavLink to={`/p/${projectId}/requests`} className={({ isActive }) => (isActive ? "on" : "")}>
            <ScrollText size={15} strokeWidth={1.75} aria-hidden />
            Requests
          </NavLink>
          <NavLink to={`/p/${projectId}/settings`} className={({ isActive }) => (isActive ? "on" : "")}>
            <Settings size={15} strokeWidth={1.75} aria-hidden />
            Settings
          </NavLink>
          {isAdmin && (
            <NavLink to={`/p/${projectId}/admin`} className={({ isActive }) => (isActive ? "on" : "")}>
              <Shield size={15} strokeWidth={1.75} aria-hidden />
              Admin
            </NavLink>
          )}
        </nav>
        {/* Help and the way out belong in the shell: signing out used to be
            reachable only from inside Account, which is a page you have to
            know exists. */}
        <div className="side-aux">
          <a href="https://kostlens.com/docs/" target="_blank" rel="noreferrer">
            <BookOpen size={15} />
            Docs
          </a>
          <a href="https://kostlens.com/contact/" target="_blank" rel="noreferrer">
            <LifeBuoy size={15} />
            Help
          </a>
          <button type="button" onClick={() => void signOut()}>
            <LogOut size={15} />
            Sign out
          </button>
        </div>

        {/* Clickable: it leads to the screen where the plan changes. It was the only
            path to subscribing and it was hidden inside Settings, so anyone who
            wanted to pay had to go looking. The usage meter went with it: it sat
            pinned at 0%, which is not a summary, it is an invented number. It comes
            back when there is real usage to show. */}
        {plan && (
          <NavLink to={`/p/${projectId}/settings`} className="side-foot">
            <div className="plan-line">
              <span>{PLANS[plan].name} plan</span>
              {plan === "free" ? <span className="upsell">Upgrade</span> : null}
            </div>
            {/**
             * Capacity, not consumption.
             *
             * There used to be a spend meter with a bar here. It went out with the
             * volume-based ruler: the plan splits by how many PEOPLE, how many
             * PROJECTS and how much HISTORY. None of that fills up over the month, so
             * there is no bar to draw. What the line says now is what the account CAN
             * have, which is exactly what changes on subscribing.
             */}
            <div className="plan-sub">
              {PLANS[plan].maxMembers === Infinity
                ? "Unlimited people"
                : `${PLANS[plan].maxMembers} person`}{" "}
              · {PLANS[plan].retentionDays}-day history
            </div>
          </NavLink>
        )}
        </div>
      </aside>

      {/* `main` and not `div`: it is the landmark a screen reader uses to jump
          straight to the content, and the target of the shortcut above.
          `tabIndex={-1}` lets focus actually land here when the shortcut is used. */}
      <main className="main" id="content" tabIndex={-1}>
        <div className="top">
          <div className="top-title">
            <h1>{title}</h1>
            {subtitle[title] && <p>{subtitle[title]}</p>}
          </div>
          <div className="top-right">
            {/**
             * The month selector only appears where it does something.
             *
             * The Overview is what reads this `month`, and nothing else: Costs,
             * Simulator, Customers and Requests have their own period tabs, computed
             * from TODAY's date. On all of those the selector sat in the header
             * looking like a global control and moved nothing: going back to June left
             * "June 2026" written above July's numbers, which is worse than having no
             * control at all.
             *
             * Two time controls on the same screen, one of them inert, was also what
             * made the corner look cluttered.
             */}
            {/**
             * How old the numbers on screen are. A LABEL, with nothing to click.
             *
             * There was a Refresh button here and it is gone. Its one honest
             * job was the minute after someone wires up the SDK and sits
             * watching an empty screen, and that is thin: the browser already
             * has a reload control, every person on earth knows where it is,
             * and a dashboard shipping its own is read as a dashboard that
             * cannot keep itself current. What actually needed saying is this
             * line, because $44.03 from three hours ago and $44.03 from now are
             * different facts and the screen drew them identically.
             *
             * Coming back to the tab still refetches on its own, which covers
             * the case the button was never needed for. See useRefreshOnFocus,
             * including why polling is the wrong answer here.
             *
             * Lives in the shell so it reads identically on Overview, Costs,
             * Customers and Requests, and so no screen grows its own version.
             */}
            {loadedAt !== null && (
              <span className="fresh" title="When this screen last received data from the server.">
                updated {sinceLabel(loadedAt)}
              </span>
            )}
            {title === "Overview" && (
              <div className="month">
                <button aria-label="Previous month" onClick={() => setMonth(shiftMonth(month, -1))}>
                  ‹
                </button>
                {/**
                 * The month is a UTC month, and saying so is not a detail.
                 *
                 * Anyone west of Greenwich sees the dashboard roll into the next
                 * month while their own calendar still says the previous one:
                 * at 20:19 in a UTC-4 timezone on 31 July it is already 1 August in UTC,
                 * and the screen looked broken to the person reading it.
                 *
                 * The clock is right and the silence was the bug. Providers
                 * close their days and their invoices in UTC, so counting in the
                 * viewer's timezone would be friendlier and would stop matching
                 * the invoice, which is the one thing this product sells. What
                 * was missing was admitting which clock is being used.
                 */}
                <span
                  className="label"
                  title="Months run in UTC, the same clock your provider closes its invoice on. Near midnight your local date can differ."
                >
                  {monthLabel(month)} <span className="tz">UTC</span>
                </span>
                <button
                  aria-label="Next month"
                  disabled={month >= currentMonth}
                  onClick={() => setMonth(shiftMonth(month, 1))}
                >
                  ›
                </button>
              </div>
            )}
            {/* The email beside the initial, not just the dot.
                In a tool that shows money, knowing WHICH ACCOUNT you are looking with
                is not decoration: someone with a personal account and a company
                account, or someone administering KostLens for a client, decides by
                what is written here. A letter inside a circle does not answer that,
                and the answer used to be two clicks away, inside Account. It
                disappears on mobile, where the bar has no room and the question rarely
                comes up. */}
            <button
              className="avatar"
              title={session.data?.user.email ?? "Account"}
              onClick={() => navigate(`/p/${projectId}/account`)}
            >
              <span className="avatar-dot">{initial}</span>
              <span className="avatar-email">{session.data?.user.email}</span>
            </button>
          </div>
        </div>
        <Outlet
          context={
            {
              month,
              projectId,
              reportLoaded,
              projectName: project?.name ?? "",
              organizationId: project?.organizationId ?? null,
              canManage: project?.role === "owner" || project?.role === "admin",
              // No sibling requirement: deleting the LAST project counts too, and on
              // Free it was the only way out, because the plan allows exactly one.
              // Whoever ends up with no project lands on onboarding, which is the
              // screen for starting clean.
              canDeleteProject: project?.role === "owner" || project?.role === "admin",
              plan,
            } satisfies ShellContext
          }
        />
      </main>
    </div>
  );
}
