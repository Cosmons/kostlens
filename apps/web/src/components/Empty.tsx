import type { ReactNode } from "react";
import { Link } from "react-router-dom";

/**
 * The product's two empty states, which until now were treated as one.
 *
 * The distinction is not about wording, it is about information. "Nothing
 * here" can mean two opposite things, and the right action differs in each:
 *
 *   COLD      : the project never received anything. There is nothing for the
 *               person to adjust; they need to know HOW to start. Getting this
 *               wrong is expensive: it is the first screen every new customer
 *               sees.
 *   NO MATCH  : data exists, just not in this month or this filter. Telling
 *               someone who ALREADY sent events to "send events with the SDK"
 *               is telling them the product does not know what happened, and
 *               they will go hunting for a bug that is not there.
 *
 * Before this, every internal screen showed a single hand-written sentence,
 * serving both cases and getting neither right.
 */

/**
 * The project has never received a single event.
 *
 * The three paths are three AUDIENCES, not three steps. Someone paying for a
 * coding tool subscription is never going to paste an SDK anywhere: listing
 * only "SDK and admin key" sent that person away on the first screen.
 */
export function ColdStart({ projectId, what }: { projectId: string; what: string }) {
  return (
    <div className="empty">
      <h3>No events yet</h3>
      <p>{what} once this project starts receiving data. Three ways in, depending on where your spend lives:</p>
      <ul className="empty-ways">
        <li>
          <b>Your app calls an API</b>: three lines of SDK.
        </li>
        <li>
          <b>Your team pays a provider directly</b>: paste an admin key in{" "}
          <Link to={`/p/${projectId}/settings`}>Settings</Link> and we import the history.
        </li>
        <li>
          <b>Your engineers use Claude Code, Cursor or Copilot</b>: no code needed. Point their
          OpenTelemetry output here with environment variables.
        </li>
      </ul>
      {/**
       * The fourth case, and the only one where the person did nothing wrong
       * they can see: they wired it up and landed here anyway.
       *
       * A rejected ingest key is answered with a 401, and the SDK's first rule
       * is that it can never break the host app, so it drops the batch quietly
       * instead of throwing. Nothing surfaces unless `onError` was passed. And
       * we cannot warn them either: a key that authenticates nobody belongs to
       * no account, so there is no inbox to write to. This screen is the only
       * place the sentence can live.
       */}
      <p className="empty-already">
        <b>Already wired one of these up?</b> Then check the key first. The SDK is built so it
        can never break your app, which means a rejected key loses events quietly instead of
        throwing. Pass <code>onError</code> when you create the client and it will start saying
        so out loud.
      </p>
      <p>
        <a href="https://kostlens.com/docs/" target="_blank" rel="noreferrer">
          Read the 5-minute quickstart
        </a>
        .
      </p>
    </div>
  );
}

/**
 * Data exists; not with this slice of it.
 *
 * The action comes as a BUTTON and not as a sentence. "Widen the period"
 * forces the person to find the control, work out which one to touch and try
 * again; a button that already does it solves the problem where the doubt
 * appeared. And the button label says what will happen, not "OK".
 */
export function NoMatch({
  title,
  children,
  action,
}: {
  title: string;
  children?: ReactNode;
  action?: { label: string; onClick: () => void };
}) {
  return (
    <div className="empty">
      <h3>{title}</h3>
      {children && <p>{children}</p>}
      {action && (
        <button className="btn ghost" onClick={action.onClick}>
          {action.label}
        </button>
      )}
    </div>
  );
}

/**
 * A load failure. Kept apart from the two above on purpose: "it did not load"
 * and "there is nothing" are different things, and swapping one for the other
 * sends someone hunting for data that exists, or giving up on data that merely
 * did not arrive.
 *
 * Always with the retry button: the cause is almost always the network, and the
 * alternative is reloading the whole page and losing the selected month.
 */
export function LoadFailed({ what, onRetry }: { what: string; onRetry?: () => void }) {
  return (
    <div className="empty">
      <h3>Couldn't load {what}</h3>
      <p>This is usually a connection hiccup, not lost data.</p>
      {onRetry && (
        <button className="btn ghost" onClick={onRetry}>
          Try again
        </button>
      )}
    </div>
  );
}
