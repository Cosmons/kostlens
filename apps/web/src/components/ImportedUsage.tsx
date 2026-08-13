import { useCallback, useEffect, useState } from "react";
import { api, usd } from "../lib/api.js";

/**
 * Spend imported from a connected account (provider admin key, seat tools).
 *
 * Shown as its own card and never added to the totals above it. A customer
 * can run the SDK and an account connection at the same time over the same
 * models; summing both would count the same tokens twice. Separate and
 * labelled is the honest presentation.
 *
 * The card hides itself when there is nothing imported, so a project that
 * only uses the SDK never sees an empty box asking to be explained.
 */
interface ImportedData {
  month: string;
  totalUsd: number;
  byModel: {
    provider: string;
    model: string;
    costUsd: number;
    inputTokens: number;
    outputTokens: number;
    priceUnknown: boolean;
  }[];
  byPerson: { endUserId: string; costUsd: number }[];
  /**
   * Connections still configured for this project. Zero with rows below means
   * every source that produced them has been removed.
   *
   * Optional because the browser keeps running the previous bundle through a
   * deploy, and this field did not exist in it.
   */
  liveConnections?: number;
}

export function ImportedUsage({ projectId, month }: { projectId: string; month: string }) {
  const [data, setData] = useState<ImportedData | null>(null);

  const load = useCallback(async () => {
    setData(await api<ImportedData>(`/v1/projects/${projectId}/imported?month=${month}`));
  }, [projectId, month]);

  useEffect(() => {
    // A failure here must not take the Overview down with it: this is an
    // extra panel, not the page.
    load().catch(() => setData(null));
  }, [load]);

  if (!data || data.totalUsd === 0) return null;

  const share = (cost: number) => (data.totalUsd > 0 ? (cost / data.totalUsd) * 100 : 0);

  return (
    <div className="card">
      <div className="head">
        <div>
          <h2>Imported from provider accounts</h2>
          <div className="sub">
            Pulled from the provider or tool account, not from the SDK. Counted separately from
            the totals above so the same tokens are never added twice.
            {data.liveConnections === 0 && (
              <>
                {" "}
                <b>
                  Nothing is refreshing this any more: the connection that imported it has been
                  removed.
                </b>{" "}
                The figures stay because they are real. Connect an account again in Settings to
                start updating them.
              </>
            )}
          </div>
        </div>
        <div className="val">{usd(data.totalUsd)}</div>
      </div>

      <div className="tbl-scroll">
        <table>
          <thead>
            <tr>
              <th>Model</th>
              <th>Tokens in</th>
              <th>Tokens out</th>
              <th>Cost</th>
              <th>Share</th>
            </tr>
          </thead>
          <tbody>
            {data.byModel.map((m) => (
              <tr key={`${m.provider}/${m.model}`}>
                <td className="cust">
                  {m.provider}/{m.model}
                  {m.priceUnknown && (
                    <span className="sub"> · no price yet, counted as $0</span>
                  )}
                </td>
                <td>{m.inputTokens.toLocaleString("en-US")}</td>
                <td>{m.outputTokens.toLocaleString("en-US")}</td>
                <td>{usd(m.costUsd)}</td>
                <td>{share(m.costUsd).toFixed(1)}%</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {data.byPerson.length > 0 && (
        <>
          <div className="sub" style={{ margin: "14px 2px 6px" }}>
            By person
          </div>
          <div className="tbl-scroll">
            <table>
              <thead>
                <tr>
                  <th>Person</th>
                  <th>Cost</th>
                  <th>Share</th>
                </tr>
              </thead>
              <tbody>
                {data.byPerson.map((p) => (
                  <tr key={p.endUserId}>
                    <td className="cust">{p.endUserId}</td>
                    <td>{usd(p.costUsd)}</td>
                    <td>{share(p.costUsd).toFixed(1)}%</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}
