import { useEffect, useState } from "react";
import type { ConnectionState, StatusResponse } from "../lib/types";

const STORAGE_KEY = "pulse-last-status-v1";
/** How long a fresh open waits for the stream before it shows the saved status. */
const GRACE_MS = 2500;
/**
 * A stream the server closed (a deploy, a proxy error page) isn't retried by
 * the browser. The first retry is quick, since a deploy takes seconds; after
 * that it backs off, so a tab left open through a long outage stays quiet.
 */
const RETRY_MS = [5000, 10000, 20000, 30000];

/** Looks this often whether the stream still brings anything. */
const WATCH_MS = 5000;
const STATES = ["operational", "degraded", "down", "unknown"];

export interface StatusView {
  status: StatusResponse | null;
  connection: ConnectionState;
  /** How far the server's clock is ahead of this device's; 0 for the saved copy. */
  clockOffset: number;
  /** The status shown is not live: the saved copy, or the last frame before the stream dropped. */
  stale: boolean;
}

/** What the page draws from is all there: storage can hold an older version's copy, or half of one. */
function usable(s: StatusResponse | null): s is StatusResponse {
  return (
    Array.isArray(s?.services) &&
    typeof s.generatedAt === "number" &&
    typeof s.pollIntervalMs === "number" &&
    STATES.includes(s.overall) &&
    s.services.every((x) => typeof x?.id === "string" && typeof x.name === "string" && STATES.includes(x.state) && Array.isArray(x.days))
  );
}

function readSaved(): StatusResponse | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StatusResponse;
    return usable(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function save(raw: string) {
  try {
    localStorage.setItem(STORAGE_KEY, raw);
  } catch {
    // Storage full or blocked: the next offline open just has nothing to show.
  }
}

export function useStatus(): StatusView {
  const [live, setLive] = useState<{ status: StatusResponse; clockOffset: number } | null>(null);
  const [saved] = useState(readSaved);
  const [connection, setConnection] = useState<ConnectionState>("connecting");
  const [graceOver, setGraceOver] = useState(false);

  useEffect(() => {
    let source: EventSource | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    let heardAt = Date.now();
    let interval = 60_000;
    const grace = setTimeout(() => setGraceOver(true), GRACE_MS);

    const connect = () => {
      clearTimeout(retry);
      source?.close();
      heardAt = Date.now();
      const es = new EventSource("/api/stream");
      source = es;

      es.addEventListener("open", () => {
        failures = 0;
        setConnection("live");
      });

      es.addEventListener("status", (event) => {
        const raw = (event as MessageEvent<string>).data;
        try {
          const status = JSON.parse(raw) as StatusResponse;
          heardAt = Date.now();
          interval = status.pollIntervalMs;
          setLive({ status, clockOffset: status.sentAt ? status.sentAt - heardAt : 0 });
          setConnection("live");
          save(raw);
        } catch {
          // ignore malformed frame, next tick corrects it
        }
      });

      es.addEventListener("error", () => {
        setGraceOver(true);
        if (es.readyState === EventSource.CONNECTING) {
          setConnection("reconnecting");
          return;
        }
        setConnection("offline");
        retry = setTimeout(connect, RETRY_MS[Math.min(failures, RETRY_MS.length - 1)]);
        failures += 1;
      });
    };

    // Back online, or back in front: don't wait out the retry timer.
    const reconnectIfClosed = () => {
      if (document.visibilityState === "visible" && source?.readyState === EventSource.CLOSED) connect();
    };

    // A connection can die without a word (a laptop that slept, a phone that changed networks):
    // the stream then stays "open" and silent for good. Two rounds missed, and it's opened anew.
    const watch = setInterval(() => {
      if (source?.readyState !== EventSource.OPEN || Date.now() - heardAt <= 2.5 * interval) return;
      setConnection("reconnecting");
      connect();
    }, WATCH_MS);

    connect();
    window.addEventListener("online", reconnectIfClosed);
    document.addEventListener("visibilitychange", reconnectIfClosed);
    return () => {
      clearTimeout(grace);
      clearTimeout(retry);
      clearInterval(watch);
      source?.close();
      window.removeEventListener("online", reconnectIfClosed);
      document.removeEventListener("visibilitychange", reconnectIfClosed);
    };
  }, []);

  if (live) {
    return { status: live.status, connection, clockOffset: live.clockOffset, stale: connection !== "live" };
  }
  if (saved && graceOver) {
    return { status: saved, connection, clockOffset: 0, stale: true };
  }
  return { status: null, connection, clockOffset: 0, stale: false };
}
