import { EventEmitter } from "events";
import { randomUUID } from "crypto";
import pg from "pg";
import { normalizeDatabaseUrl } from "@/lib/env";

export type LiveEventPayload = {
  id: string;
  eventName: string;
  userId: string | null;
  sessionId: string | null;
  properties: unknown;
  pageUrl: string | null;
  country: string | null;
  device: string | null;
  browser: string | null;
  createdAt: string;
  projectId: string;
  projectName: string;
};

type WireMessage = {
  instanceId: string;
  organizationId: string;
  event: LiveEventPayload;
};

export class LiveEventHub {
  private emitter = new EventEmitter();
  private subscriberCounts = new Map<string, number>();
  private readonly MAX_SUBSCRIBERS_PER_TENANT = 50;
  readonly instanceId = randomUUID();
  private listenerClient: pg.Client | null = null;
  private publisherPool: pg.Pool | null = null;
  private isListening = false;

  constructor(customDatabaseUrl?: string) {
    this.emitter.setMaxListeners(500);
    this.initPostgresListener(customDatabaseUrl);
  }

  private initPostgresListener(customDatabaseUrl?: string) {
    const connStr =
      customDatabaseUrl?.trim() ||
      process.env.DATABASE_URL_LIVE_EVENTS?.trim() ||
      process.env.DATABASE_URL_APP?.trim();

    const pgListenDisabled =
      !customDatabaseUrl &&
      (process.env.ATLAS_DISABLE_PG_LISTEN === "true" ||
        (process.env.VERCEL === "1" && !process.env.DATABASE_URL_LIVE_EVENTS?.trim()));

    // When no connection string is provided, in test environment without customDatabaseUrl,
    // or on Vercel/serverless without a dedicated session listener URL, fall back to in-memory.
    if (!connStr || pgListenDisabled || (process.env.NODE_ENV === "test" && !customDatabaseUrl)) {
      return;
    }

    let listenerConnStr = normalizeDatabaseUrl(connStr);
    if (!customDatabaseUrl && !process.env.DATABASE_URL_LIVE_EVENTS?.trim()) {
      try {
        const parsed = new URL(listenerConnStr);
        // PgBouncer transaction poolers (e.g. Render port 6432 or ?pgbouncer=true) do not support session LISTEN/NOTIFY.
        if (
          parsed.port === "6432" ||
          parsed.searchParams.get("pgbouncer")?.toLowerCase() === "true"
        ) {
          return;
        }
        listenerConnStr = parsed.toString();
      } catch {
        return;
      }
    }

    try {
      this.publisherPool = new pg.Pool({
        connectionString: listenerConnStr,
        max: 2,
        idleTimeoutMillis: 30000,
      });

      const startListener = async () => {
        if (this.isListening) return;
        try {
          const client = new pg.Client({ connectionString: listenerConnStr });
          await client.connect();
          await client.query("LISTEN atlas_live_events");
          this.listenerClient = client;
          this.isListening = true;

          client.on("notification", (msg) => {
            if (msg.channel !== "atlas_live_events" || !msg.payload) return;
            try {
              const data = JSON.parse(msg.payload) as WireMessage;
              // Ignore notifications broadcast by this exact instance to avoid double-firing
              if (data.instanceId === this.instanceId) return;

              if (data.organizationId && data.event) {
                this.emitter.emit(this.channel(data.organizationId), data.event);
              }
            } catch {
            }
          });

          client.on("error", () => {
            this.isListening = false;
            try { client.end(); } catch { }
            this.listenerClient = null;
            setTimeout(startListener, 5000);
          });
        } catch {
          this.isListening = false;
          setTimeout(startListener, 10000);
        }
      };

      void startListener();
    } catch {
    }
  }

  async close(): Promise<void> {
    this.isListening = false;
    if (this.listenerClient) {
      try {
        await this.listenerClient.end();
      } catch { }
      this.listenerClient = null;
    }
    if (this.publisherPool) {
      try {
        await this.publisherPool.end();
      } catch { }
      this.publisherPool = null;
    }
    this.emitter.removeAllListeners();
    this.subscriberCounts.clear();
  }

  private channel(organizationId: string): string {
    return `tenant:${organizationId}`;
  }

  publish(organizationId: string, event: LiveEventPayload): void {
    if (!organizationId) return;

    this.emitter.emit(this.channel(organizationId), event);
    if (this.publisherPool) {
      const payload: WireMessage = {
        instanceId: this.instanceId,
        organizationId,
        event,
      };

      const serialized = JSON.stringify(payload);
      if (serialized.length <= 7500) {
        this.publisherPool
          .query("SELECT pg_notify('atlas_live_events', $1)", [serialized])
          .catch(() => {
          });
      }
    }
  }

  subscribe(
    organizationId: string,
    listener: (event: LiveEventPayload) => void
  ): { unsubscribe: () => void; ok: boolean; reason?: string } {
    const ch = this.channel(organizationId);
    const current = this.subscriberCounts.get(ch) ?? 0;

    if (current >= this.MAX_SUBSCRIBERS_PER_TENANT) {
      return {
        ok: false,
        reason: `Maximum concurrent live streams (${this.MAX_SUBSCRIBERS_PER_TENANT}) reached for this organization`,
        unsubscribe: () => { },
      };
    }

    this.subscriberCounts.set(ch, current + 1);
    this.emitter.on(ch, listener);

    let active = true;
    const unsubscribe = () => {
      if (!active) return;
      active = false;
      this.emitter.off(ch, listener);
      const updated = (this.subscriberCounts.get(ch) ?? 1) - 1;
      if (updated <= 0) {
        this.subscriberCounts.delete(ch);
      } else {
        this.subscriberCounts.set(ch, updated);
      }
    };

    return { ok: true, unsubscribe };
  }
}

const globalForEventHub = globalThis as unknown as {
  atlasEventHub?: LiveEventHub;
};

export const eventHub =
  globalForEventHub.atlasEventHub ?? new LiveEventHub();

if (process.env.NODE_ENV !== "production") {
  globalForEventHub.atlasEventHub = eventHub;
}
