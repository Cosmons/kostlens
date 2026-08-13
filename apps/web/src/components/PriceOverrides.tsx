import { useCallback, useEffect, useState, type FormEvent } from "react";
import { api } from "../lib/api.js";
import { useToast } from "./Toast.js";

/**
 * "The rate I actually pay."
 *
 * The shared catalog is list price, which is right for most people and
 * wrong for exactly the customers worth the most: anyone on an enterprise
 * agreement, a committed-use discount or a reseller contract is paying a
 * number no public source publishes. Until now those customers had a
 * dashboard that was confidently incorrect, and the only fix was to email
 * us.
 *
 * A rate set here beats the catalog for this project and nobody else's, and
 * it is versioned the same way the catalog is: saving closes the old row
 * and opens a new one, so what last month's calls cost never moves.
 */

interface PriceRow {
  provider: string;
  model: string;
  inputPerMTok: number;
  outputPerMTok: number;
  cachedInputPerMTok: number | null;
  effectiveFrom: string;
}

const money = (n: number) => "$" + n.toFixed(n < 1 ? 4 : 2);
const fmtDate = (iso: string) =>
  new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

export function PriceOverrides({
  projectId,
  /**
   * A negotiated rate changes the cost the WHOLE organization sees, so saving
   * and deleting require owner or admin. A member keeps READING the table:
   * knowing which price their bills are computed at is not a privilege, it is
   * the minimum for trusting the number.
   *
   * This only hides the control. The API is what refuses.
   */
  canManage,
}: {
  projectId: string;
  canManage: boolean;
}) {
  const toast = useToast();
  const [rows, setRows] = useState<PriceRow[]>([]);
  const [provider, setProvider] = useState("");
  const [model, setModel] = useState("");
  const [input, setInput] = useState("");
  const [output, setOutput] = useState("");
  const [cached, setCached] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const res = await api<{ prices: PriceRow[] }>(`/v1/projects/${projectId}/prices`);
    setRows(res.prices);
  }, [projectId]);

  useEffect(() => {
    load().catch(() => setRows([]));
  }, [load]);

  async function save(e: FormEvent) {
    e.preventDefault();
    const inputNum = Number(input);
    const outputNum = Number(output);
    if (!provider.trim() || !model.trim()) {
      toast.error("Provider and model are both required.");
      return;
    }
    if (!Number.isFinite(inputNum) || !Number.isFinite(outputNum)) {
      toast.error("Rates must be numbers, in dollars per million tokens.");
      return;
    }
    setBusy(true);
    try {
      await api(`/v1/projects/${projectId}/prices`, {
        method: "PUT",
        body: JSON.stringify({
          provider: provider.trim().toLowerCase(),
          model: model.trim(),
          inputPerMTok: inputNum,
          outputPerMTok: outputNum,
          cachedInputPerMTok: cached.trim() === "" ? null : Number(cached),
        }),
      });
      setProvider("");
      setModel("");
      setInput("");
      setOutput("");
      setCached("");
      await load();
      toast.success("Rate saved. New calls use it from now on.");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't save that rate.");
    } finally {
      setBusy(false);
    }
  }

  async function remove(row: PriceRow) {
    setBusy(true);
    try {
      const q = `provider=${encodeURIComponent(row.provider)}&model=${encodeURIComponent(row.model)}`;
      await api(`/v1/projects/${projectId}/prices?${q}`, { method: "DELETE" });
      await load();
      toast.success(`${row.model} is back on list price.`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't remove that rate.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card">
      <h2>Your rates</h2>
      <div className="sub">
        We price every call from a public catalog. If you have negotiated terms, or a model no
        public list covers, put your real numbers here and this project uses them instead. Rates
        are US dollars per million tokens.
      </div>

      {rows.length > 0 && (
        <div className="tbl-scroll" style={{ marginTop: 14 }}>
          <table>
            <thead>
              <tr>
                <th>Model</th>
                <th>Input</th>
                <th>Output</th>
                <th>Cached input</th>
                <th>In use since</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={`${r.provider}/${r.model}`}>
                  <td className="cust">
                    {r.provider}/{r.model}
                  </td>
                  <td>{money(r.inputPerMTok)}</td>
                  <td>{money(r.outputPerMTok)}</td>
                  <td>{r.cachedInputPerMTok === null ? "-" : money(r.cachedInputPerMTok)}</td>
                  <td>{fmtDate(r.effectiveFrom)}</td>
                  <td>
                    {canManage && (
                      <button className="btn ghost small" disabled={busy} onClick={() => remove(r)}>
                        Use list price
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {canManage && (
      <form className="inline-form price-form" onSubmit={save}>
        <input
          placeholder="Provider (openai, azure...)"
          aria-label="Provider"
          value={provider}
          onChange={(e) => setProvider(e.target.value)}
        />
        <input
          placeholder="Model"
          aria-label="Model"
          value={model}
          onChange={(e) => setModel(e.target.value)}
        />
        <input
          type="number"
          step="any"
          min="0"
          placeholder="Input $/M"
          aria-label="Input dollars per million tokens"
          value={input}
          onChange={(e) => setInput(e.target.value)}
        />
        <input
          type="number"
          step="any"
          min="0"
          placeholder="Output $/M"
          aria-label="Output dollars per million tokens"
          value={output}
          onChange={(e) => setOutput(e.target.value)}
        />
        <input
          type="number"
          step="any"
          min="0"
          placeholder="Cached $/M (optional)"
          aria-label="Cached input dollars per million tokens"
          value={cached}
          onChange={(e) => setCached(e.target.value)}
        />
        <button className="btn" disabled={busy}>
          Save rate
        </button>
      </form>
      )}

      {/* Said plainly, because the alternative is a customer assuming their
          whole history just changed. */}
      <div className="sub" style={{ marginTop: 10 }}>
        A saved rate applies to calls from the moment you save it. Earlier calls keep the price
        that was in force when they happened, so past months never move. The exception is calls we could
        not price at all, which get repaired automatically within minutes.
      </div>
    </div>
  );
}
