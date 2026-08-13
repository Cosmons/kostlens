export type PeriodKey = "month" | "30d" | "90d" | "all";

const PERIODS: { key: PeriodKey; label: string }[] = [
  { key: "month", label: "This month" },
  { key: "30d", label: "30d" },
  { key: "90d", label: "90d" },
  { key: "all", label: "All time" },
];

/** Returns from/to (YYYY-MM-DD) for a preset; undefined = unbounded. */
export function periodRange(key: PeriodKey): { from?: string; to?: string } {
  const today = new Date();
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  if (key === "all") return {};
  if (key === "month") {
    const month = today.toISOString().slice(0, 7);
    return { from: `${month}-01`, to: iso(today) };
  }
  const days = key === "30d" ? 30 : 90;
  const from = new Date(today.getTime() - days * 24 * 60 * 60 * 1000);
  return { from: iso(from), to: iso(today) };
}

export function PeriodTabs({
  value,
  onChange,
}: {
  value: PeriodKey;
  onChange: (key: PeriodKey) => void;
}) {
  return (
    <div className="tabs" role="tablist" aria-label="Period">
      {PERIODS.map((p) => (
        <button
          key={p.key}
          role="tab"
          aria-selected={value === p.key}
          className={`tab${value === p.key ? " on" : ""}`}
          onClick={() => onChange(p.key)}
        >
          {p.label}
        </button>
      ))}
    </div>
  );
}
