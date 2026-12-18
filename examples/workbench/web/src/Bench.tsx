// The bench: what the server measured of Nest from real use (each run's time to its first event
// and first token, its duration, its events, attempts, recoveries, steers and approvals), and the
// scripted scenarios, which run on a Nest of their own.
import { useEffect, useState } from "react";

import type { ThreadInfo } from "nest";

import type { BenchResponse, CatalogEntry, RunMetric, ScenarioId } from "../../shared/api.ts";
import { api } from "./api.ts";
import { ago, duration } from "./ui.tsx";

const SCENARIOS: ReadonlyArray<{ id: ScenarioId; label: string; detail: string }> = [
  { id: "concurrent", label: "Concurrent threads", detail: "Six threads at once" },
  { id: "delegate", label: "Parent with children", detail: "Three child threads, then resume" },
  { id: "interrupt", label: "Interrupt mid-turn", detail: "Cancel after the first token" },
  { id: "steer", label: "Steer mid-turn", detail: "A steer while the turn streams" },
  { id: "approval", label: "Approval round trip", detail: "An edit under ask" },
  { id: "restart", label: "Restart mid-turn", detail: "Close the worker, open another" },
];

const median = (values: ReadonlyArray<number>) => {
  if (values.length === 0) {
    return undefined;
  }
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
    : sorted[middle];
};

const Stat = ({
  label,
  value,
  detail,
}: {
  label: string;
  value: string;
  detail?: string | undefined;
}) => (
  <div className="stat">
    <small>{label}</small>
    <b>{value}</b>
    {detail === undefined ? null : <small>{detail}</small>}
  </div>
);

export const Bench = ({
  threads,
  catalog,
  onOpenThread,
}: {
  threads: ReadonlyArray<ThreadInfo>;
  catalog: ReadonlyArray<CatalogEntry> | undefined;
  onOpenThread: (thread: string) => void;
}) => {
  const [bench, setBench] = useState<BenchResponse>();
  const [running, setRunning] = useState<ScenarioId>();
  const [target, setTarget] = useState("fake");
  const [error, setError] = useState<string>();

  useEffect(() => {
    let live = true;
    const load = () =>
      void api.bench().then(
        (next) => live && setBench(next),
        () => {},
      );
    load();
    const timer = setInterval(load, 2000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, []);

  const run = async (scenario: ScenarioId) => {
    setRunning(scenario);
    setError(undefined);
    try {
      await api.scenario({ scenario, ...(target === "fake" ? {} : { model: target }) });
      setBench(await api.bench());
    } catch (error_) {
      setError(error_ instanceof Error ? error_.message : String(error_));
    } finally {
      setRunning(undefined);
    }
  };

  const runs: ReadonlyArray<RunMetric> = bench?.runs ?? [];
  const ended = runs.filter((m) => m.endedAt !== undefined);
  const titleOf = (thread: string) => threads.find((t) => t.id === thread)?.title ?? thread;
  const realModels = (catalog ?? [])
    .filter((entry) => entry.available && entry.name !== "fake")
    .flatMap((entry) =>
      entry.models.slice(0, 6).map((model) => ({
        value: `${entry.name}/${model.id}`,
        label: `${entry.label} · ${model.label}`,
      })),
    );

  return (
    <div className="bench">
      <header className="bench-head">
        <b>Bench</b>
        <small>Nest as an orchestrator, measured from this workbench&rsquo;s own runs</small>
      </header>
      <div className="stats">
        <Stat label="Runs" value={String(runs.length)} detail={`${ended.length} ended`} />
        <Stat
          label="First event, median"
          value={duration(median(runs.flatMap((m) => m.firstEventMs ?? [])))}
          detail="dispatch → harness's first event"
        />
        <Stat
          label="First token, median"
          value={duration(median(runs.flatMap((m) => m.firstTokenMs ?? [])))}
          detail="dispatch → first text"
        />
        <Stat
          label="Duration, median"
          value={duration(median(ended.flatMap((m) => m.durationMs ?? [])))}
        />
        <Stat
          label="Failed"
          value={String(ended.filter((m) => m.state === "failed").length)}
          detail={`${ended.filter((m) => m.state === "cancelled").length} cancelled`}
        />
        <Stat
          label="Recovered"
          value={String(runs.reduce((sum, m) => sum + m.recovered, 0))}
          detail={
            bench === undefined
              ? undefined
              : `${bench.boot.recoveredRuns} since this start · Nest opened in ${duration(bench.boot.openMs)}`
          }
        />
      </div>

      <section className="bench-section">
        <div className="section-head">
          <b>Scenarios</b>
          <small>Each runs on a Nest of its own, on a temporary store and repository</small>
          <span className="spacer" />
          <label className="target">
            <small>on</small>
            <select value={target} onChange={(event) => setTarget(event.target.value)}>
              <option value="fake">the scripted harness</option>
              {realModels.map((model) => (
                <option key={model.value} value={model.value}>
                  {model.label}
                </option>
              ))}
            </select>
          </label>
        </div>
        {error === undefined ? null : <div className="run-error">{error}</div>}
        <div className="scenarios">
          {SCENARIOS.map((scenario) => {
            const last = bench?.scenarios.find((result) => result.scenario === scenario.id);
            return (
              <div key={scenario.id} className="scenario">
                <div className="scenario-head">
                  <b>{scenario.label}</b>
                  <small>{scenario.detail}</small>
                  <span className="spacer" />
                  <button
                    type="button"
                    className="quiet"
                    disabled={running !== undefined}
                    onClick={() => void run(scenario.id)}
                  >
                    {running === scenario.id ? "Running…" : "Run"}
                  </button>
                </div>
                {last === undefined ? (
                  <small className="muted">Not run yet</small>
                ) : (
                  <>
                    <div className="scenario-result">
                      <span className={last.ok ? "ok" : "bad"}>
                        {last.ok ? "passed" : "failed"}
                      </span>
                      <small>
                        {last.model} · {duration(last.durationMs)} ·{" "}
                        {ago(last.startedAt) === "now" ? "just now" : `${ago(last.startedAt)} ago`}
                      </small>
                    </div>
                    {last.error === undefined ? null : (
                      <div className="error-text">{last.error}</div>
                    )}
                    <dl className="measurements">
                      {last.measurements.map((measurement) => (
                        <div key={measurement.label}>
                          <dt>{measurement.label}</dt>
                          <dd>
                            {measurement.unit === "ms"
                              ? duration(measurement.value)
                              : String(measurement.value)}
                          </dd>
                        </div>
                      ))}
                    </dl>
                    {last.notes.map((note) => (
                      <small key={note} className="muted">
                        {note}
                      </small>
                    ))}
                  </>
                )}
              </div>
            );
          })}
        </div>
      </section>

      <section className="bench-section">
        <div className="section-head">
          <b>Runs</b>
          <small>
            Newest first. A first token marked ~ is from the stored message: its deltas went unseen.
          </small>
        </div>
        {runs.length === 0 ? (
          <div className="empty-pane">
            <small>No runs yet. Send a message in a thread, or run a scenario.</small>
          </div>
        ) : (
          <table className="runs">
            <thead>
              <tr>
                <th>Thread</th>
                <th>Model</th>
                <th>Origin</th>
                <th>State</th>
                <th>First event</th>
                <th>First token</th>
                <th>Duration</th>
                <th>Events</th>
                <th>Tools</th>
                <th>Attempts</th>
                <th>Recovered</th>
                <th>Steers</th>
                <th>Approvals</th>
                <th>Tokens</th>
              </tr>
            </thead>
            <tbody>
              {runs.slice(0, 150).map((m) => (
                <tr key={m.run} title={m.error}>
                  <td>
                    <button type="button" className="link" onClick={() => onOpenThread(m.thread)}>
                      {titleOf(m.thread)}
                    </button>
                  </td>
                  <td>{m.model ?? "—"}</td>
                  <td>{m.origin === "agent" ? `child · ${m.depth}` : m.origin}</td>
                  <td className={`state ${m.state}`}>{m.state}</td>
                  <td>{duration(m.firstEventMs)}</td>
                  <td>
                    {m.firstTokenApprox ? "~" : ""}
                    {duration(m.firstTokenMs)}
                  </td>
                  <td>{duration(m.durationMs)}</td>
                  <td>
                    {m.storedEvents}
                    <small> +{m.liveEvents} live</small>
                  </td>
                  <td>{m.tools}</td>
                  <td>{m.attempts}</td>
                  <td>{m.recovered}</td>
                  <td>{m.steers}</td>
                  <td>{m.requests}</td>
                  <td>
                    {m.outputTokens === undefined ? "—" : `${m.inputTokens ?? 0}/${m.outputTokens}`}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
};
