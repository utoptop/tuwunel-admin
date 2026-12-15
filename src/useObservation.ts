import { useEffect, useState } from "react";
import { request, type Data } from "./api";

// Each tab receives only its section. Only the metrics view keeps a rolling buffer.
export function useObservation(view: string) {
  const [response, setResponse] = useState<Data>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision((v) => v + 1);

  useEffect(() => {
    let history: Data[] = [];
    let timer: number | undefined;
    let active: AbortController | undefined;
    let failures = 0;
    const cancel = () => {
      window.clearTimeout(timer);
      active?.abort();
      active = undefined;
    };

    async function poll() {
      if (document.hidden || active) return;
      const controller = new AbortController();
      active = controller;
      const timeout = window.setTimeout(() => controller.abort(), 15000);
      setBusy(true);
      try {
        const since = history.at(-1)?.at;
        const query = new URLSearchParams({ view });
        if (view === "metrics" && Number.isSafeInteger(since))
          query.set("since", String(since));
        const result = await request(
          "/observability?" + query,
          "GET",
          undefined,
          controller.signal,
        );
        if (active !== controller) return;
        const snapshot = result.snapshot;
        if (view === "metrics" && snapshot) {
          // A collector restart or a long pause returns an entire new window.
          history = snapshot.historyDelta
            ? [...history, ...snapshot.history].slice(-snapshot.historyCount)
            : snapshot.history;
          snapshot.history = history;
        } else history = [];
        setResponse({ view, ...result });
        setError("");
        failures = 0;
      } catch (e) {
        if (active !== controller) return;
        failures++;
        setError(
          controller.signal.aborted
            ? "采集快照读取超时，稍后自动重试"
            : (e as Error).message,
        );
      } finally {
        window.clearTimeout(timeout);
        if (active === controller) {
          active = undefined;
          setBusy(false);
          const delay = view === "metrics" ? 5000 : 15000;
          timer = window.setTimeout(
            poll,
            Math.min(60000, delay * 2 ** Math.min(failures, 4)),
          );
        }
      }
    }
    const visibility = () => {
      cancel();
      if (document.hidden) setBusy(false);
      else void poll();
    };
    setError("");
    timer = window.setTimeout(poll, 0);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      cancel();
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [view, revision]);

  const current = response?.view === view ? response : undefined;
  // Do not keep showing a healthy badge or permit reload after a failed poll.
  const data =
    current && error
      ? { ...current, stale: true, reloadAvailable: false }
      : current;
  return { data, error, busy, refresh };
}
