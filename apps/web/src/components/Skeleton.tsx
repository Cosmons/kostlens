/**
 * Loading placeholders shaped like the content that replaces them.
 *
 * "Loading..." makes a page feel broken for the second it is there: the
 * layout is empty, then everything jumps in at once. A skeleton keeps the
 * shape, so the eye stays where it was and the arriving data lands in
 * place instead of shoving the page around.
 *
 * These take the dimensions of the real thing on purpose. A placeholder
 * that does not match what replaces it just moves the jump later.
 */

export function SkeletonOverview() {
  return (
    <div className="content" aria-busy="true" aria-label="Loading dashboard">
      <div className="kpis">
        {[0, 1, 2, 3].map((i) => (
          <div className="card kpi" key={i}>
            <div className="sk sk-line" style={{ width: "58%", height: 11 }} />
            <div className="sk sk-line" style={{ width: "72%", height: 26, marginTop: 8 }} />
            <div className="sk sk-line" style={{ width: "46%", height: 12, marginTop: 6 }} />
          </div>
        ))}
      </div>
      <div className="card">
        <div className="sk sk-line" style={{ width: 140, height: 13 }} />
        <div className="sk sk-chart" />
      </div>
      <div className="duo">
        {[0, 1].map((i) => (
          <div className="card" key={i}>
            <div className="sk sk-line" style={{ width: 120, height: 13 }} />
            <div style={{ marginTop: 14 }}>
              {[0, 1, 2, 3, 4].map((r) => (
                <div className="sk sk-line" key={r} style={{ height: 12, marginTop: 12 }} />
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/** Rows inside an existing card, for pages that keep their header visible. */
export function SkeletonRows({ rows = 6, label = "Loading" }: { rows?: number; label?: string }) {
  return (
    <div style={{ marginTop: 12 }} aria-busy="true" aria-label={label}>
      {Array.from({ length: rows }, (_, i) => (
        <div className="sk sk-line" key={i} style={{ height: 13, marginTop: 13 }} />
      ))}
    </div>
  );
}

export function SkeletonSettings() {
  return (
    <div className="content" aria-busy="true" aria-label="Loading settings">
      {[0, 1, 2].map((i) => (
        <div className="card" key={i}>
          <div className="sk sk-line" style={{ width: 150, height: 13 }} />
          <div className="sk sk-line" style={{ width: "70%", height: 11, marginTop: 8 }} />
          <div style={{ marginTop: 16 }}>
            {[0, 1, 2].map((r) => (
              <div className="sk sk-line" key={r} style={{ height: 13, marginTop: 13 }} />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
