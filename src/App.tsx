import { useCallback, useEffect, useState } from "react";
import { AccountsView } from "./AccountsView";
import { accountsBrowser, type AccountsBrowser } from "./accounts-client";
import { ApiError, KanbusClient, type Configuration, type IssueRecord } from "./client";
import {
  AccountsConfirmationError,
  finishSignIn,
  hasAttemptedAccountsConfirmation,
  getAccessToken,
  setLocalToken,
  signIn,
  signOut,
  type AuthenticationConfiguration,
} from "./auth";
import { AdminShell, PAGES, pageHref, readLocation, type Page } from "./admin/Shell";
import { BillingContext, useBillingState } from "./admin/BillingProvider";
import { BillingSettingsView } from "./admin/BillingSettingsView";
import { BillingView } from "./admin/BillingView";
import { EngagementsView } from "./admin/EngagementsView";
import { InvoiceView } from "./admin/InvoiceView";
import { PaymentView, RecordPaymentView } from "./admin/PaymentViews";
import { LeadsView } from "./admin/LeadsView";
import { PipelineView } from "./admin/PipelineView";
import { RaiseInvoiceView } from "./admin/RaiseInvoiceView";
import { attention } from "./billing/derive";
import { billingBrowser, unavailableBilling } from "./billing/client";
import type { BillingClient } from "./billing/types";
import { localDate } from "./prospect";
import { TodayView, type TodaySummary } from "./admin/TodayView";
import { KANBUS_API_PATH } from "./board";
import { LeadPage, LeadPlaceholder } from "./admin/LeadPage";
import { issuePath, pathFor } from "./deep-links";
import { BrandMark, Eyebrow, Unavailable, Wordmark } from "./shared/ui";

const syntheticReview = import.meta.env.MODE === "synthetic-review";
const authentication: AuthenticationConfiguration | null =
  !syntheticReview && import.meta.env.VITE_COGNITO_CLIENT_ID
    ? {
        domain: import.meta.env.VITE_COGNITO_DOMAIN_URL,
        clientId: import.meta.env.VITE_COGNITO_CLIENT_ID,
        redirectUri: import.meta.env.VITE_COGNITO_REDIRECT_URI,
        logoutUri: import.meta.env.VITE_COGNITO_LOGOUT_URI,
        accountsBffUrl: import.meta.env.VITE_ACCOUNTS_BFF_URL,
      }
    : null;
const api = new KanbusClient(
  `${(import.meta.env.VITE_KANBUS_API_URL ?? "").replace(/\/$/, "")}${KANBUS_API_PATH}`,
  syntheticReview ? () => null : getAccessToken,
  undefined,
  syntheticReview,
);
const directory = accountsBrowser(import.meta.env.VITE_ACCOUNTS_BFF_URL);
// The build sets VITE_BILLING_ROUTES from `ledger.enabled` in billing/deployment.json (vite.config.ts), so the pages
// turn on with the backend routes, as one reviewed change. Off, the console shows billing as not yet available.
const productionBilling: BillingClient = import.meta.env.VITE_BILLING_ROUTES
  ? billingBrowser(import.meta.env.VITE_ACCOUNTS_BFF_URL)
  : unavailableBilling;
interface Clients {
  directory: AccountsBrowser;
  billing: BillingClient;
}

const UNAVAILABLE_PAGES: Partial<Record<Page, string>> = {
  team: "Anthus staff and their CRM roles will be managed here. Roles are assigned in the identity service for now.",
};

export function App() {
  const [signedIn, setSignedIn] = useState(
    syntheticReview || (!/[?&](code|error)=/.test(window.location.search) && Boolean(getAccessToken())),
  );
  // True while returning from Google: show progress, never the sign-in screen again.
  const [completingSignIn, setCompletingSignIn] = useState(
    () => Boolean(authentication) && /[?&](code|error)=/.test(window.location.search),
  );
  const [accessDenied, setAccessDenied] = useState(false);
  const [configuration, setConfiguration] = useState<Configuration | null>(null);
  const [{ page, account, issueId, billing: billingRoute }, setLocation] = useState(() => readLocation());
  // Synthetic review swaps in a fixture of fictional clients. It is imported on demand, so a production bundle
  // never contains it.
  const [clients, setClients] = useState<Clients | null>(
    syntheticReview ? null : { directory, billing: productionBilling },
  );
  useEffect(() => {
    if (!syntheticReview) return;
    // Read now: the address is replaced with its path before the import finishes.
    const review = new URLSearchParams(window.location.search);
    void import("./billing/synthetic").then(({ syntheticBilling, syntheticDirectory }) => {
      setClients({
        directory: syntheticDirectory(),
        billing: syntheticBilling({
          today: localDate(),
          readOnly: review.get("access") === "read",
          stripeConnected: review.get("stripe") === "connected",
        }),
      });
    });
  }, []);
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<IssueRecord | null>(null);
  const [creating, setCreating] = useState(false);
  const [focusNextAction, setFocusNextAction] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [version, setVersion] = useState(0);
  const [today, setToday] = useState<TodaySummary | null>(null);
  // Why the lead at the address is not on screen: it does not exist, or it could not be read.
  const [leadProblem, setLeadProblem] = useState<{ id: string; message: string; missing: boolean } | null>(
    null,
  );
  const [accountName, setAccountName] = useState<string | null>(null);

  const navigate = useCallback((next: Page, nextAccount: string | null = null) => {
    const address = pageHref(next, nextAccount);
    if (window.location.pathname === address) window.history.replaceState(null, "", address);
    else window.history.pushState(null, "", address);
    setLocation({ page: next, account: nextAccount, issueId: null });
    setError("");
    setNotice("");
    setSelected(null);
    setCreating(false);
  }, []);
  // Opens an address inside the console, such as a billing page, without a page load.
  const go = useCallback((href: string) => {
    window.history.pushState(null, "", href);
    setLocation(readLocation());
    setError("");
    setNotice("");
    setSelected(null);
    setCreating(false);
    window.scrollTo(0, 0);
  }, []);
  // Billing loads only once signed in: returning from Google, the token arrives after the first render, and a load
  // started before it would fail with "Sign in again" and never retry.
  const billingState = useBillingState(signedIn && clients ? clients.billing : unavailableBilling, go);
  useEffect(() => {
    const restore = () => setLocation(readLocation());
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, []);
  // One path per location: older ?view= links and a trailing slash are replaced, never left in history.
  useEffect(() => {
    if (completingSignIn || window.location.pathname === "/auth/callback") return;
    // A billing address is already a path, and may name the account a new invoice opens for.
    if (billingRoute) return;
    const canonical = pathFor({ page, account, issueId });
    if (`${window.location.pathname}${window.location.search}` !== canonical)
      window.history.replaceState(null, "", canonical);
  }, [page, account, issueId, billingRoute, completingSignIn]);
  const showProspect = useCallback((record: IssueRecord | null, replace = false) => {
    const address = record ? issuePath(record.issue.id) : pageHref("pipeline");
    if (replace) window.history.replaceState(null, "", address);
    else window.history.pushState(null, "", address);
    setLocation({ page: "pipeline", account: null, issueId: record?.issue.id ?? null });
    setSelected(record);
  }, []);
  useEffect(() => {
    if (!configuration || page !== "pipeline") return;
    if (!issueId) {
      setSelected(null);
      setLeadProblem(null);
      return;
    }
    if (selected?.issue.id === issueId) return;
    setLeadProblem(null);
    let current = true;
    void api
      .issue(issueId)
      .then((record) => {
        if (!current) return;
        setSelected(record);
        setCreating(false);
      })
      .catch((cause: Error) => {
        if (!current) return;
        const missing = cause instanceof ApiError && cause.status === 404;
        setLeadProblem({
          id: issueId,
          missing,
          message: missing
            ? `The item ${issueId} could not be found. It may have been removed, or the link may be wrong.`
            : cause.message,
        });
      });
    return () => {
      current = false;
    };
  }, [configuration, page, issueId, selected]);
  useEffect(() => {
    let name: string = PAGES[page].label;
    if (issueId)
      name =
        selected?.issue.id === issueId
          ? String(selected.issue.custom?.company || selected.issue.title)
          : leadProblem?.id === issueId && leadProblem.missing
            ? "Lead not found"
            : "Lead";
    else if (page === "accounts" && account) name = accountName ?? "Account";
    document.title = `${name} · Prospectus · Anthus`;
  }, [page, account, issueId, selected, leadProblem, accountName]);

  useEffect(() => {
    if (authentication)
      void finishSignIn(authentication, () => setSignedIn(true))
        .then(() => {
          setSignedIn(Boolean(getAccessToken()));
          setLocation(readLocation());
        })
        .catch((cause: Error) => {
          if (cause instanceof AccountsConfirmationError) {
            setSignedIn(Boolean(getAccessToken()));
            navigate("accounts");
          }
          setError(cause.message);
        })
        .finally(() => setCompletingSignIn(false));
  }, [navigate]);
  useEffect(() => {
    if (!signedIn) return;
    void api
      .config()
      .then(setConfiguration)
      .catch((cause: Error) => {
        setAccessDenied(cause instanceof ApiError && cause.status === 403);
        setError(cause.message);
      });
  }, [signedIn]);

  const reportError = useCallback((message: string) => {
    setNotice("");
    setError(message);
  }, []);

  async function write(action: () => Promise<IssueRecord>) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await action();
      if (page === "pipeline") showProspect(result, Boolean(issueId));
      else setSelected(result);
      setCreating(false);
      setFocusNextAction(false);
      setNotice(
        result.catalog_pending
          ? "Saved. The shared view is catching up; this record contains your latest changes."
          : "Saved.",
      );
      setVersion((value) => value + 1);
      return true;
    } catch (cause) {
      setError(
        cause instanceof ApiError && cause.status === 409
          ? "Someone changed this prospect. Reload the latest record before saving again."
          : (cause as Error).message,
      );
      return false;
    } finally {
      setBusy(false);
    }
  }

  function openProspect(record: IssueRecord, nextStep = false) {
    showProspect(record);
    setCreating(false);
    setError("");
    setNotice("");
    setFocusNextAction(nextStep);
    if (nextStep) setNotice("Set the next action and follow-up date, then save changes.");
  }

  if (!clients)
    return (
      <SignInFrame>
        <Eyebrow>•••••• Anthus · Prospectus</Eyebrow>
        <h1>Prospectus</h1>
        <p role="status">Loading the synthetic review…</p>
      </SignInFrame>
    );

  if (!signedIn && completingSignIn && !error)
    return (
      <SignInFrame>
        <Eyebrow>•••••• Anthus · Prospectus</Eyebrow>
        <h1>Prospectus</h1>
        <p role="status">Signing you in…</p>
      </SignInFrame>
    );

  if (!signedIn)
    return (
      <SignInFrame>
        <Eyebrow>•••••• Anthus · Prospectus</Eyebrow>
        <h1>Prospectus</h1>
        <p>Your sales conversations and customer accounts, with a clear next step.</p>
        {error && (
          <p role="alert" className="one-alert">
            {error}
          </p>
        )}
        {authentication ? (
          <button
            type="button"
            className="one-button primary tall"
            onClick={() => void signIn(authentication).catch((cause: Error) => setError(cause.message))}
          >
            Sign in with Google
          </button>
        ) : import.meta.env.DEV ? (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              setLocalToken(String(new FormData(event.currentTarget).get("token")));
              setSignedIn(true);
            }}
          >
            <label>
              Local access token
              <input name="token" type="password" required autoComplete="off" />
            </label>
            <button className="one-button primary tall">Open local workspace</button>
          </form>
        ) : (
          <p>Workspace sign-in has not been configured.</p>
        )}
        {!authentication && import.meta.env.DEV ? (
          <small>
            Local preview · Google sign-in is off here. Paste the token that npm run preview:local wrote to
            local-data/review-token.txt.
          </small>
        ) : (
          <small>Private workspace · Sign in with Google, then request workspace access.</small>
        )}
      </SignInFrame>
    );

  // The admin console is for Anthus staff only: without CRM access, nothing of it is shown.
  if (accessDenied)
    return (
      <SignInFrame>
        <Eyebrow>•••••• Anthus · Prospectus</Eyebrow>
        <h1>Workspace access pending</h1>
        <p>
          You are signed in. Prospectus is the Anthus staff console; an administrator must assign workspace
          access before you can use it.
        </p>
        <p>If access was just assigned, refresh your sign-in to load the new permissions.</p>
        {authentication && (
          <button
            type="button"
            className="one-button primary tall"
            onClick={() => void signIn(authentication).catch((cause: Error) => setError(cause.message))}
          >
            Refresh access
          </button>
        )}
        <button type="button" className="one-button tall" onClick={() => signOut(authentication)}>
          Sign out
        </button>
      </SignInFrame>
    );

  if (!configuration)
    return (
      <SignInFrame>
        <Eyebrow>•••••• Anthus · Prospectus</Eyebrow>
        <h1>Prospectus</h1>
        {error ? (
          <p role="alert" className="one-alert">
            {error}
          </p>
        ) : (
          <p role="status">Checking workspace access…</p>
        )}
        <button type="button" className="one-button tall" onClick={() => signOut(authentication)}>
          Sign out
        </button>
      </SignInFrame>
    );

  const person = configuration.actor_id;
  const billingAttention =
    billingState.overview.status === "ready"
      ? attention(
          billingState.overview.data.accounts,
          billingState.overview.data.invoices,
          billingState.overview.data.payments,
          localDate(),
          billingState.overview.data.engagements,
        ).length
      : 0;
  const shell = (
    <AdminShell
      page={page}
      onNavigate={(next) => navigate(next)}
      counts={{
        ...(today ? { today: { value: today.due, alert: today.overdue > 0 } } : {}),
        ...(billingAttention ? { billing: { value: billingAttention, alert: true } } : {}),
      }}
      search={search}
      onSearch={(value) => {
        setSearch(value);
        if (
          page === "today" ||
          page === "billing" ||
          page === "settings" ||
          page === "engagements" ||
          UNAVAILABLE_PAGES[page] ||
          issueId
        )
          navigate("pipeline");
      }}
      searchPlaceholder={page === "accounts" ? "Search accounts" : "Search prospects"}
      onNewProspect={() => {
        navigate("pipeline");
        setSelected(null);
        setCreating(true);
      }}
      person={person}
      onSignOut={syntheticReview ? undefined : () => signOut(authentication)}
      banner={
        syntheticReview && (
          <p className="one-demo">
            <strong>LAN synthetic review only.</strong> Made-up .invalid contacts only. No email, accounts, or
            production records. <a href="/request-demo">Synthetic inquiry form</a>
          </p>
        )
      }
    >
      <div style={{ flex: "999 1 560px", minWidth: 0, display: "flex", flexDirection: "column" }}>
        {page !== "accounts" && (error || notice) && (
          <div style={{ padding: "16px 28px 0" }}>
            {error ? (
              <div role="alert" className="one-alert">
                <span>{error}</span>
                {selected && (
                  <button
                    type="button"
                    className="one-button small"
                    onClick={() =>
                      void api.issue(selected.issue.id).then((record) => {
                        setSelected(record);
                        setError("");
                      })
                    }
                  >
                    Reload latest record
                  </button>
                )}
              </div>
            ) : (
              <p role="status" className="one-status notice">
                {notice}
              </p>
            )}
          </div>
        )}
        {page === "accounts" ? (
          <AccountsView
            client={clients.directory}
            tab={billingRoute?.kind === "account-billing" ? "billing" : "overview"}
            onOverview={() => navigate("accounts", account)}
            search={search}
            account={account}
            onAccountChange={(id) => navigate("accounts", id)}
            onTitle={setAccountName}
            automaticConfirmationAllowed={() => !hasAttemptedAccountsConfirmation()}
            onConnect={async () => {
              if (!authentication) throw new Error("Sign-in is not configured.");
              await signIn(authentication, await clients.directory.challenge());
            }}
          />
        ) : page === "billing" ? (
          billingRoute?.kind === "invoice" ? (
            <InvoiceView key={billingRoute.reference} reference={billingRoute.reference} />
          ) : billingRoute?.kind === "new-invoice" ? (
            <RaiseInvoiceView />
          ) : billingRoute?.kind === "payment" ? (
            <PaymentView key={billingRoute.id} id={billingRoute.id} />
          ) : billingRoute?.kind === "new-payment" ? (
            <RecordPaymentView />
          ) : (
            <BillingView />
          )
        ) : page === "settings" ? (
          <BillingSettingsView />
        ) : page === "engagements" ? (
          <EngagementsView />
        ) : UNAVAILABLE_PAGES[page] ? (
          <main className="one-main narrow" aria-label={PAGES[page].label}>
            <div className="one-pagehead">
              <div>
                <Eyebrow>
                  •••••• {PAGES[page].group} / {PAGES[page].label}
                </Eyebrow>
                <h1>{PAGES[page].label}</h1>
              </div>
            </div>
            <Unavailable title="Not yet available">
              <span>{UNAVAILABLE_PAGES[page]}</span>
            </Unavailable>
          </main>
        ) : page === "leads" ? (
          <LeadsView
            api={api}
            configuration={configuration}
            version={version}
            search={search}
            onOpen={(record) => openProspect(record)}
            onError={reportError}
            onNotice={setNotice}
          />
        ) : page === "today" ? (
          <TodayView
            api={api}
            configuration={configuration}
            version={version}
            write={write}
            busy={busy}
            onOpen={(record) => openProspect(record)}
            onComplete={(record) => openProspect(record, true)}
            onNavigatePipeline={() => navigate("pipeline")}
            onNavigateAccounts={() => navigate("accounts")}
            onSummary={setToday}
            onError={reportError}
          />
        ) : issueId ? (
          selected?.issue.id === issueId ? (
            <LeadPage
              key={`${selected.issue.id}-${selected.revision}`}
              record={selected}
              configuration={configuration}
              busy={busy}
              write={write}
              api={api}
              onError={reportError}
              onNavigatePipeline={() => navigate("pipeline")}
              onOpenIssue={(id) =>
                void api.issue(id).then(showProspect, (cause: Error) => reportError(cause.message))
              }
              focusNextAction={focusNextAction}
            />
          ) : (
            <LeadPlaceholder
              missing={leadProblem?.id === issueId && leadProblem.missing}
              message={leadProblem?.id === issueId ? leadProblem.message : "Loading lead…"}
              onNavigatePipeline={() => navigate("pipeline")}
            />
          )
        ) : (
          <PipelineView
            api={api}
            configuration={configuration}
            version={version}
            search={search}
            onSelect={(record) => {
              showProspect(record);
              setFocusNextAction(false);
            }}
            creating={creating}
            onCreating={setCreating}
            busy={busy}
            write={write}
            onError={reportError}
          />
        )}
      </div>
    </AdminShell>
  );
  return <BillingContext.Provider value={billingState}>{shell}</BillingContext.Provider>;
}

function SignInFrame({ children }: { children: React.ReactNode }) {
  return (
    <div className="one one-signin">
      <div className="one-stripe" aria-hidden="true" />
      <header className="one-header">
        <span className="one-brand">
          <BrandMark />
          <Wordmark />
        </span>
        <span className="one-tag">ADMIN · PROSPECTUS</span>
      </header>
      <div className="one-signin-body">
        <main className="one-signin-card sign-in">{children}</main>
      </div>
    </div>
  );
}
