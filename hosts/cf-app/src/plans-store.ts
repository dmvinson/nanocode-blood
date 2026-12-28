import { Plans, Routes, type Store } from "nanocode-ts/plans";
import type { SqlHost } from "../../ts/Contracts.ts";
import { queryRaw } from "../../cloudflare/Sql.ts";

export function initPlansSchema(sql: SqlHost): void {
  sql.exec(
    "CREATE TABLE IF NOT EXISTS mws_plans (" +
      "key TEXT PRIMARY KEY, " +
      "revision INTEGER NOT NULL DEFAULT 0, " +
      "payload TEXT NOT NULL" +
      ")",
  );
}

export function createSqlitePlanStore(sql: SqlHost): Store.Store {
  initPlansSchema(sql);
  return {
    async load(key: string): Promise<Store.Record> {
      const rows = queryRaw(sql, "SELECT revision, payload FROM mws_plans WHERE key = ?", key);
      if (rows.length === 0) return { revision: 0, payload: undefined };
      return {
        revision: Number(rows[0]![0] ?? 0),
        payload: String(rows[0]![1] ?? ""),
      };
    },
    async compareAndSwap(
      key: string,
      options: Store.compareAndSwap.Options,
    ): Promise<number | undefined> {
      return sql.transactionSync(() => {
        const rows = queryRaw(sql, "SELECT revision FROM mws_plans WHERE key = ?", key);
        const curRev = rows.length === 0 ? 0 : Number(rows[0]![0] ?? 0);
        if (curRev !== options.revision) return undefined;
        const nextRev = curRev + 1;
        if (rows.length === 0) {
          sql.exec(
            "INSERT INTO mws_plans (key, revision, payload) VALUES (?, ?, ?)",
            key,
            nextRev,
            options.payload,
          );
        } else {
          sql.exec(
            "UPDATE mws_plans SET revision = ?, payload = ? WHERE key = ? AND revision = ?",
            nextRev,
            options.payload,
            key,
            curRev,
          );
        }
        return nextRev;
      });
    },
  };
}

export function createPlanAccount(sql: SqlHost, accountId: string): Plans.Account {
  return Plans.account(createSqlitePlanStore(sql), { account: accountId });
}

export async function handlePlansRoute(
  request: Request,
  sql: SqlHost,
  accountId: string,
): Promise<Response | undefined> {
  const acct = createPlanAccount(sql, accountId);
  const url = new URL(request.url);
  if (url.pathname === "/_plans_rpc" && request.method === "POST") {
    const body = (await request.json()) as {
      op: "signedIn" | "inject" | "rejected";
      provider: Plans.Provider;
      generation?: string;
    };
    try {
      if (body.op === "signedIn") return Response.json({ ok: true, value: await acct.signedIn(body.provider) });
      if (body.op === "inject") return Response.json({ ok: true, value: await acct.inject(body.provider) });
      if (body.op === "rejected") {
        await acct.rejected(body.provider, { generation: String(body.generation ?? "") });
        return Response.json({ ok: true });
      }
      return Response.json({ ok: false, error: "unknown rpc op" }, { status: 400 });
    } catch (err) {
      return Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 401 });
    }
  }
  return Routes.handle(request, { prefix: "/plans", account: () => acct });
}

export function createRemotePlanAccount(
  doNamespace: { idFromName(n: string): unknown; get(id: unknown): { fetch(r: Request): Promise<Response> } },
  visitorId: string,
): Plans.Account {
  const stub = () => doNamespace.get(doNamespace.idFromName("plans:" + visitorId));
  const rpc = async <T>(payload: Record<string, unknown>): Promise<T> => {
    const resp = await stub().fetch(
      new Request("https://do.internal/_plans_rpc", {
        method: "POST",
        headers: { "content-type": "application/json", "x-nanocode-visitor": visitorId },
        body: JSON.stringify(payload),
      }),
    );
    const json = (await resp.json()) as { ok: boolean; value?: T; error?: string };
    if (!json.ok) throw new Error(json.error || "plan rpc failed");
    return json.value as T;
  };
  return {
    status: () => { throw new Error("use /plans route"); },
    signIn: () => { throw new Error("use /plans route"); },
    complete: () => { throw new Error("use /plans route"); },
    signOut: () => { throw new Error("use /plans route"); },
    signedIn: (provider) => rpc<boolean>({ op: "signedIn", provider }),
    inject: (provider) => rpc<Plans.Injection>({ op: "inject", provider }),
    rejected: (provider, options) => rpc<void>({ op: "rejected", provider, generation: options.generation }),
  };
}
