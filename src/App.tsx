import { FormEvent, ReactNode, useEffect, useMemo, useState } from "react";
import LiveView from "./LiveView";
import { configured, deviceName, supabase } from "./lib/supabase";

type Page = "live" | "stats" | "loot" | "logs" | "chat" | "settings";
type Status = Record<string, any>;

const STALE_MS = 15000;

function ageLabel(iso?: string) {
  if (!iso) return "--";
  const age = Math.max(0, Date.now() - new Date(iso).getTime());
  return Math.round(age / 1000) + "s";
}

function vitalsLabel(current?: number | null, max?: number | null, percent?: number | null) {
  if (current != null && max != null) return current + "/" + max;
  if (percent == null) return "--";
  return Math.round(Number(percent)) + "%";
}

function Bar({ value, color }: { value?: number | null; color: string }) {
  const width = Math.max(0, Math.min(100, Number(value || 0)));
  return (
    <div className="h-2 rounded bg-slate-800">
      <div className={"h-2 rounded " + color} style={{ width: width + "%" }} />
    </div>
  );
}

function Panel({ title, children }: { title: string; children: ReactNode }) {
  const [open, setOpen] = useState(true);
  return (
    <section className="rounded-xl border border-slate-800 bg-slate-950/70 p-3">
      <button className="mb-2 flex w-full items-center justify-between text-left text-sm font-semibold" onClick={() => setOpen(!open)}>
        <span>{title}</span>
        <span className="md:hidden">{open ? "−" : "+"}</span>
      </button>
      <div className={open ? "block" : "hidden md:block"}>{children}</div>
    </section>
  );
}

export default function App() {
  const [sessionReady, setSessionReady] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [page, setPage] = useState<Page>("live");
  const [devices, setDevices] = useState<any[]>([]);
  const [deviceId, setDeviceId] = useState("");
  const [status, setStatus] = useState<Status | null>(null);
  const [logs, setLogs] = useState<any[]>([]);
  const [chat, setChat] = useState<any[]>([]);
  const [loot, setLoot] = useState<any[]>([]);
  const [shot, setShot] = useState<any>(null);
  const [shotUrl, setShotUrl] = useState("");
  const [livePreview, setLivePreview] = useState(true);
  const [intervalSec, setIntervalSec] = useState(5);
  const [connection, setConnection] = useState("connecting");
  const [lastUpdate, setLastUpdate] = useState("");
  const [fullscreen, setFullscreen] = useState(false);
  const [viewMode, setViewMode] = useState<"screenshot" | "live">("screenshot");
  const viewerId = useMemo(() => crypto.randomUUID(), []);

  useEffect(() => {
    if (!configured) return;
    supabase.auth.getSession().then(({ data }) => setSessionReady(Boolean(data.session)));
    const { data } = supabase.auth.onAuthStateChange((_event, session) => setSessionReady(Boolean(session)));
    return () => data.subscription.unsubscribe();
  }, []);

  async function login(event: FormEvent) {
    event.preventDefault();
    setError("");
    if (!configured) {
      setError("Brak VITE_SUPABASE_URL lub VITE_SUPABASE_PUBLISHABLE_KEY.");
      return;
    }
    const result = await supabase.auth.signInWithPassword({ email, password });
    if (result.error) setError(result.error.message);
  }

  async function loadDevices() {
    const result = await supabase.from("devices").select("id,name").order("name");
    const rows = result.data || [];
    setDevices(rows);
    const preferred = rows.find((row) => row.name === deviceName) || rows[0];
    const id = preferred?.id || "";
    setDeviceId(id);
    return id;
  }

  async function refresh(id: string) {
    if (!id) return;
    const visible = document.visibilityState === "visible";
    const [statusRes, logsRes, chatRes, lootRes, shotRes] = await Promise.all([
      supabase.from("device_status").select("*").eq("device_id", id).maybeSingle(),
      supabase.from("device_logs").select("*").eq("device_id", id).order("created_at", { ascending: false }).limit(80),
      supabase.from("game_chat").select("*").eq("device_id", id).order("created_at", { ascending: false }).limit(80),
      supabase.from("loot_summary").select("*").eq("device_id", id).order("quantity", { ascending: false }),
      supabase.from("latest_screenshot").select("*").eq("device_id", id).maybeSingle(),
    ]);
    if (statusRes.data) setStatus(statusRes.data);
    setLogs(logsRes.data || []);
    setChat(chatRes.data || []);
    setLoot(lootRes.data || []);
    setShot(shotRes.data || null);
    setLastUpdate(new Date().toLocaleTimeString());
    setConnection(statusRes.error ? "polling" : "online");
    if (shotRes.data?.storage_path && livePreview && visible && viewMode === "screenshot") {
      const signed = await supabase.storage.from("screenshots").createSignedUrl(shotRes.data.storage_path, 60);
      if (signed.data?.signedUrl) {
        const joiner = signed.data.signedUrl.includes("?") ? "&" : "?";
        setShotUrl(signed.data.signedUrl + joiner + "frame=" + encodeURIComponent(shotRes.data.frame_id || "") + "&t=" + Date.now());
      }
    }
  }

  useEffect(() => {
    if (!sessionReady) return;
    let cancelled = false;
    let timer = 0;
    let retry = 0;
    const channels: any[] = [];
    const subscribe = (id: string) => {
      ["device_status", "device_logs", "game_chat", "loot_summary", "latest_screenshot"].forEach((table) => {
        const channel = supabase
          .channel(table + "-" + id + "-" + Date.now())
          .on("postgres_changes", { event: "*", schema: "public", table, filter: "device_id=eq." + id }, () => refresh(id))
          .subscribe((state) => {
            if (state === "SUBSCRIBED") setConnection("realtime");
            if (state === "CHANNEL_ERROR" || state === "TIMED_OUT") {
              setConnection("polling");
              window.clearTimeout(retry);
              retry = window.setTimeout(() => {
                channels.splice(0).forEach((item) => supabase.removeChannel(item));
                subscribe(id);
              }, 4000);
            }
          });
        channels.push(channel);
      });
    };
    (async () => {
      const id = await loadDevices();
      if (!id || cancelled) return;
      await refresh(id);
      timer = window.setInterval(() => refresh(id), 4000);
      subscribe(id);
    })();
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.clearTimeout(retry);
      channels.forEach((channel) => supabase.removeChannel(channel));
    };
  }, [sessionReady, livePreview, deviceId, viewMode]);

  useEffect(() => {
    if (!sessionReady || !deviceId) return;
    const beat = async () => {
      const user = (await supabase.auth.getUser()).data.user;
      if (!user) return;
      await supabase.from("viewer_sessions").upsert({
        device_id: deviceId,
        viewer_session_id: viewerId,
        user_id: user.id,
        last_seen_at: new Date().toISOString(),
        visibility_status: document.visibilityState === "visible" ? "visible" : "hidden",
      });
    };
    beat();
    const timer = window.setInterval(beat, 10000);
    const onVis = () => beat();
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVis);
      supabase.from("viewer_sessions").delete().eq("device_id", deviceId).eq("viewer_session_id", viewerId);
    };
  }, [sessionReady, deviceId, viewerId]);

  useEffect(() => {
    if (!livePreview || !deviceId) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible" && viewMode === "screenshot") refresh(deviceId);
    }, Math.max(2, intervalSec) * 1000);
    return () => window.clearInterval(timer);
  }, [livePreview, intervalSec, deviceId, viewMode]);

  if (!sessionReady) {
    return (
      <main className="mx-auto flex min-h-screen max-w-md items-center p-6">
        <form className="grid w-full gap-3 rounded-2xl border border-slate-800 bg-slate-950 p-6" onSubmit={login}>
          <h1 className="text-xl font-semibold">Login</h1>
          {!configured && <p className="text-sm text-amber-300">Uzupełnij VITE_SUPABASE_URL i VITE_SUPABASE_PUBLISHABLE_KEY.</p>}
          <input className="rounded bg-slate-900 p-2" placeholder="Email" value={email} onChange={(e) => setEmail(e.target.value)} />
          <input className="rounded bg-slate-900 p-2" placeholder="Password" type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
          {error && <p className="text-sm text-rose-400">{error}</p>}
          <button className="rounded bg-cyan-700 px-3 py-2">Zaloguj</button>
        </form>
      </main>
    );
  }

  const stale = !status?.updated_at || Date.now() - new Date(status.updated_at).getTime() > STALE_MS;
  const stats = status?.session_statistics || {};
  const shotBytes = Number(shot?.file_size_bytes || 0);
  const estimateKb = Math.round((shotBytes * (3600 / Math.max(2, intervalSec))) / 1024);

  return (
    <main className="min-h-screen p-3 md:p-6">
      <header className="mb-4 flex flex-wrap items-center gap-2">
        <h1 className="mr-auto text-lg font-semibold">RO Remote Monitor</h1>
        {devices.length > 1 && (
          <select className="rounded bg-slate-800 px-2 py-1 text-sm" value={deviceId} onChange={(e) => setDeviceId(e.target.value)}>
            {devices.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        )}
        {(["live", "stats", "loot", "logs", "chat", "settings"] as Page[]).map((item) => (
          <button key={item} className={"rounded px-3 py-1 text-sm " + (page === item ? "bg-cyan-800" : "bg-slate-800")} onClick={() => setPage(item)}>
            {item}
          </button>
        ))}
        <button className="rounded bg-slate-800 px-3 py-1 text-sm" onClick={() => supabase.auth.signOut()}>
          Wyloguj
        </button>
      </header>
      <p className="mb-3 text-xs text-slate-400">
        {connection} · last update {lastUpdate || "--"} · {stale ? "STALE / OFFLINE" : "LIVE"}
        {stale ? " · dane nie są aktualne" : ""}
      </p>
      {page === "live" && (
        <div className="grid gap-3 lg:grid-cols-2">
          <Panel title="GAME PREVIEW">
            <div className="mb-2 flex flex-wrap gap-2">
              <button
                className={"rounded px-3 py-1 text-sm " + (viewMode === "screenshot" ? "bg-cyan-800" : "bg-slate-800")}
                onClick={() => setViewMode("screenshot")}
              >
                Screenshot
              </button>
              <button
                className={"rounded px-3 py-1 text-sm " + (viewMode === "live" ? "bg-cyan-800" : "bg-slate-800")}
                onClick={() => setViewMode("live")}
              >
                Live Stream
              </button>
            </div>
            {viewMode === "live" && deviceId ? (
              <LiveView deviceId={deviceId} viewerId={viewerId} onBack={() => setViewMode("screenshot")} />
            ) : shotUrl ? (
              <button type="button" className="w-full" onClick={() => setFullscreen(true)}>
                <img src={shotUrl} alt="Latest game frame" className="w-full rounded" />
              </button>
            ) : (
              <p>Brak klatki.</p>
            )}
            {viewMode === "screenshot" && (
              <>
                <p className="mt-2 text-xs text-slate-400">
                  {shot?.captured_at || "--"} · age {ageLabel(shot?.captured_at)}
                </p>
                <div className="mt-2 flex flex-wrap gap-2">
                  <button className="rounded bg-slate-800 px-2 py-1 text-sm" onClick={() => deviceId && refresh(deviceId)}>
                    Odśwież
                  </button>
                  <label className="text-sm">
                    <input type="checkbox" checked={livePreview} onChange={(e) => setLivePreview(e.target.checked)} /> auto
                  </label>
                </div>
              </>
            )}
          </Panel>
          <Panel title="CHARACTER STATUS">
            <p>
              {status?.character_name || "--"} · {status?.map_name || "--"}
            </p>
            <p>
              X/Y {status?.position_x ?? "--"}, {status?.position_y ?? "--"}
            </p>
            <p>HP {stale ? "--" : vitalsLabel(stats.hp_current, stats.hp_max, status?.hp_percent)}</p>
            <Bar value={stale ? 0 : status?.hp_percent} color="bg-rose-500" />
            <p className="mt-2">SP {stale ? "--" : vitalsLabel(stats.sp_current, stats.sp_max, status?.sp_percent)}</p>
            <Bar value={stale ? 0 : status?.sp_percent} color="bg-sky-500" />
            <p className="mt-2">
              Ping {stale ? "--" : status?.ping_ms ?? "--"} · {stale ? "OFFLINE" : status?.connection_status}
            </p>
          </Panel>
          <Panel title="COMBAT STATUS">
            <p>{status?.current_target || "brak celu"}</p>
            <Bar value={stale ? 0 : status?.target_hp_percent} color="bg-amber-500" />
            <p>
              {status?.current_state} · {Math.round(status?.combat_duration_sec || 0)}s
            </p>
          </Panel>
          <Panel title="NAVIGATION">
            <p>
              {status?.current_waypoint || "--"} / {status?.total_waypoints ?? 0}
            </p>
            <p>
              Cel {status?.destination_x ?? "--"}, {status?.destination_y ?? "--"}
            </p>
          </Panel>
          <Panel title="SESSION STATISTICS">
            <p>Czas sesji: {Math.round(stats.session_duration_sec || 0)}s</p>
            <p>
              Kille: {stats.kills_total ?? stats.confirmed_kills ?? 0} · {Number(stats.kills_per_hour || 0).toFixed(1)}/h
            </p>
            <ul className="mt-2 grid gap-1 text-sm">
              {Object.entries(stats.kills_by_mob || {}).map(([name, count]) => (
                <li key={name}>
                  {name} · {String(count)}
                </li>
              ))}
            </ul>
            <p>
              Karty {stats.cards || 0} · ekwipunek {stats.equipment || 0} · loot {stats.loot_total || 0}
            </p>
          </Panel>
          <Panel title="RECENT RARE ITEMS">
            <p>{stats.latest_rare_item || "--"}</p>
            <p className="text-sm text-slate-400">
              {stats.latest_rare_quantity || 0} · {stats.latest_rare_status || "brak"} · {stats.latest_rare_at || "--"}
            </p>
          </Panel>
          <Panel title="LIVE LOGS">
            <ul className="grid max-h-48 gap-1 overflow-auto text-sm">
              {logs.slice(0, 12).map((item) => (
                <li key={item.id}>
                  {item.created_at} · {item.severity} · {item.category} · {item.message}
                </li>
              ))}
            </ul>
          </Panel>
          <Panel title="GAME CHAT">
            <ul className="grid max-h-48 gap-1 overflow-auto text-sm">
              {chat.slice(0, 12).map((item) => (
                <li key={item.id} className={/\bcard\b/i.test(String(item.message || "")) ? "font-bold text-yellow-300" : ""}>
                  {item.created_at} · {item.channel} · {item.sender} · {item.message}
                </li>
              ))}
            </ul>
          </Panel>
        </div>
      )}
      {page === "stats" && (
        <Panel title="SESSION STATISTICS">
          <p>Start: {stats.session_start || "--"}</p>
          <p>Czas sesji: {Math.round(stats.session_duration_sec || 0)}s</p>
            <p>
              Kille: {stats.kills_total ?? stats.confirmed_kills ?? 0} · {Number(stats.kills_per_hour || 0).toFixed(1)}/h
            </p>
            <ul className="mt-2 grid gap-1 text-sm">
              {Object.entries(stats.kills_by_mob || {}).map(([name, count]) => (
                <li key={name}>
                  {name} · {String(count)}
                </li>
              ))}
            </ul>
            <p>
              Karty {stats.cards || 0} · ekwipunek {stats.equipment || 0} · loot {stats.loot_total || 0}
            </p>
            <p>Wersja: {stats.app_version || "--"}</p>
        </Panel>
      )}
      {page === "loot" && (
        <Panel title="LOOT">
          <ul className="grid gap-1 text-sm">
            {loot.map((item) => (
              <li key={item.item_name}>
                {item.item_name} · {item.category} · {item.quantity}
              </li>
            ))}
          </ul>
          <p className="mt-2 text-sm">Ostatni: {stats.latest_rare_item || "--"}</p>
        </Panel>
      )}
      {page === "logs" && (
        <Panel title="LIVE LOGS">
          <ul className="grid gap-1 text-sm">
            {logs.map((item) => (
              <li key={item.id}>
                {item.created_at} · {item.severity} · {item.category} · {item.message}
              </li>
            ))}
          </ul>
        </Panel>
      )}
      {page === "chat" && (
        <Panel title="GAME CHAT">
          <ul className="grid gap-1 text-sm">
            {chat.map((item) => (
              <li key={item.id} className={/\bcard\b/i.test(String(item.message || "")) ? "font-bold text-yellow-300" : ""}>
                {item.created_at} · {item.channel} · {item.sender} · {item.message}
              </li>
            ))}
          </ul>
        </Panel>
      )}
      {page === "settings" && (
        <Panel title="SETTINGS">
          <label className="grid gap-1 text-sm">
            Screenshot refresh interval
            <input className="rounded bg-slate-900 p-2" type="number" value={intervalSec} onChange={(e) => setIntervalSec(Number(e.target.value))} />
          </label>
          <p className="mt-2 text-sm">Szacowany transfer klatek: {estimateKb} KB/h</p>
          <p className="mt-2 text-xs text-slate-400">Dashboard jest tylko do odczytu. Nie steruje grą. Szacunek nie jest danymi rozliczeniowymi Supabase.</p>
        </Panel>
      )}
      {fullscreen && shotUrl && (
        <div className="fixed inset-0 z-20 flex items-center justify-center bg-black/90 p-4" onClick={() => setFullscreen(false)}>
          <img src={shotUrl} alt="Fullscreen game frame" className="max-h-full max-w-full" />
        </div>
      )}
    </main>
  );
}
