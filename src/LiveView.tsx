import { useEffect, useRef, useState } from "react";
import { supabase } from "./lib/supabase";

type Props = {
  deviceId: string;
  viewerId: string;
  onBack: () => void;
};

const DEFAULT_STUN = "stun:stun.l.google.com:19302";

function iceFrom(servers: any[]) {
  const list = Array.isArray(servers) ? servers.filter((item) => item && item.urls) : [];
  if (!list.length) return [{ urls: DEFAULT_STUN }];
  return list;
}

function normalizeIce(payload: any): RTCIceCandidateInit | null {
  if (!payload) return null;
  const candidate = typeof payload === "string" ? payload : String(payload.candidate || "");
  if (!candidate) return null;
  let idx = Number(payload.sdpMLineIndex);
  if (!Number.isInteger(idx) || idx < 0 || idx > 32) idx = 0;
  const init: RTCIceCandidateInit = {
    candidate,
    sdpMid: payload.sdpMid == null || payload.sdpMid === "" ? "0" : String(payload.sdpMid),
    sdpMLineIndex: idx,
  };
  if (payload.usernameFragment) init.usernameFragment = String(payload.usernameFragment);
  return init;
}

async function subscribeWithTimeout(channel: any, ms: number) {
  await Promise.race([
    channel.subscribe(),
    new Promise((resolve) => window.setTimeout(resolve, ms)),
  ]);
}

export default function LiveView({ deviceId, viewerId, onBack }: Props) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const sessionRef = useRef("");
  const channelRef = useRef<any>(null);
  const pendingIce = useRef<RTCIceCandidateInit[]>([]);
  const remoteReady = useRef(false);
  const seenSignals = useRef<Set<number>>(new Set());
  const [status, setStatus] = useState("connecting");
  const [error, setError] = useState("");
  const [quality, setQuality] = useState("balanced");
  const [fps, setFps] = useState(0);
  const [bitrate, setBitrate] = useState(0);
  const [path, setPath] = useState("--");
  const [diag, setDiag] = useState("");
  const qualityRef = useRef(quality);
  const reconnects = useRef(0);
  qualityRef.current = quality;

  async function sendSignal(kind: string, payload: any) {
    const sessionId = sessionRef.current;
    if (!sessionId) return;
    const body = { sessionId, deviceId, kind, payload, role: "viewer", ts: Date.now() };
    const channel = channelRef.current;
    if (channel) {
      try {
        await channel.send({ type: "broadcast", event: "signal", payload: body });
      } catch (_error) {
        // REST fallback still delivers the message.
      }
    }
    const inserted = await supabase.from("stream_signals").insert({
      session_id: sessionId,
      device_id: deviceId,
      sender_role: "viewer",
      kind,
      payload: payload || {},
    });
    if (inserted.error) {
      setError("Signaling failed: " + inserted.error.message);
    }
  }

  async function applySignal(message: any) {
    if (!message || message.sessionId !== sessionRef.current || message.role === "viewer") return;
    const pc = pcRef.current;
    if (!pc) throw new Error("Peer connection is not ready.");
    if (message.kind === "offer" && message.payload) {
      await pc.setRemoteDescription(message.payload);
      remoteReady.current = true;
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await sendSignal("answer", { type: answer.type, sdp: answer.sdp });
      const queued = pendingIce.current.splice(0);
      for (const candidate of queued) {
        await pc.addIceCandidate(candidate).catch(() => undefined);
      }
      setStatus("negotiating");
    } else if (message.kind === "ice" && message.payload) {
      const candidate = normalizeIce(message.payload);
      if (!candidate) return;
      if (!remoteReady.current) pendingIce.current.push(candidate);
      else await pc.addIceCandidate(candidate).catch(() => undefined);
    } else if (message.kind === "hangup") {
      setStatus("ended");
      setError("Desktop stopped the stream.");
    }
  }

  async function pollSignals() {
    const sessionId = sessionRef.current;
    if (!sessionId || !pcRef.current) return;
    const result = await supabase
      .from("stream_signals")
      .select("id,sender_role,kind,payload")
      .eq("session_id", sessionId)
      .eq("sender_role", "producer")
      .order("created_at", { ascending: true })
      .limit(40);
    if (result.error) {
      setError("Signaling poll failed: " + result.error.message);
      return;
    }
    const rows = result.data || [];
    const ids: number[] = [];
    for (const row of rows) {
      if (seenSignals.current.has(row.id)) continue;
      await applySignal({ sessionId, role: "producer", kind: row.kind, payload: row.payload });
      seenSignals.current.add(row.id);
      ids.push(row.id);
    }
    if (ids.length) await supabase.from("stream_signals").delete().in("id", ids);
  }

  async function readStats() {
    const pc = pcRef.current;
    if (!pc) return;
    const stats = await pc.getStats();
    let frames = 0;
    let bytes = 0;
    let route = path;
    stats.forEach((report) => {
      if (report.type === "inbound-rtp" && report.kind === "video") {
        frames = Number(report.framesPerSecond || 0);
        bytes = Number(report.bytesReceived || 0);
      }
      if (report.type === "candidate-pair" && report.state === "succeeded" && (report.nominated || report.selected)) {
        const local = stats.get(report.localCandidateId);
        const remote = stats.get(report.remoteCandidateId);
        const types = [local?.candidateType, remote?.candidateType];
        route = types.includes("relay") ? "TURN Relay" : "Direct P2P";
      }
    });
    setFps(Math.round(frames));
    setPath(route);
    const video = videoRef.current;
    if (video) setDiag(video.videoWidth + "x" + video.videoHeight + " · " + (pc.connectionState || pc.iceConnectionState));
    const now = Date.now();
    const previous = (readStats as any).prev || { at: now, bytes };
    const elapsed = Math.max(0.2, (now - previous.at) / 1000);
    setBitrate(Math.round(((bytes - previous.bytes) * 8) / elapsed));
    (readStats as any).prev = { at: now, bytes };
  }

  async function cleanup(reason: string) {
    const sessionId = sessionRef.current;
    try {
      if (sessionId) {
        await sendSignal("hangup", { reason });
        await supabase.from("stream_sessions").update({ status: "ended", error: reason, updated_at: new Date().toISOString() }).eq("id", sessionId);
      }
    } catch (_error) {
      // Session cleanup is best-effort; the desktop timeout still stops capture.
    }
    sessionRef.current = "";
    seenSignals.current = new Set();
    if (channelRef.current) {
      await supabase.removeChannel(channelRef.current);
      channelRef.current = null;
    }
    if (pcRef.current) {
      pcRef.current.close();
      pcRef.current = null;
    }
    if (videoRef.current) videoRef.current.srcObject = null;
  }

  async function connect() {
    setError("");
    setStatus("connecting");
    remoteReady.current = false;
    pendingIce.current = [];
    seenSignals.current = new Set();
    const user = (await supabase.auth.getUser()).data.user;
    if (!user) {
      setError("Login required.");
      setStatus("error");
      return;
    }
    const created = await supabase
      .from("stream_sessions")
      .insert({
        device_id: deviceId,
        viewer_user_id: user.id,
        viewer_session_id: viewerId,
        status: "requested",
        quality: qualityRef.current,
        viewer_heartbeat_at: new Date().toISOString(),
      })
      .select("id,ice_servers,status,error")
      .maybeSingle();
    if (created.error || !created.data?.id) {
      setStatus("error");
      setError(created.error?.message || "Could not start a live session. Another viewer may already be connected.");
      return;
    }
    sessionRef.current = created.data.id;
    let iceServers = created.data.ice_servers;
    const waitUntil = Date.now() + 12000;
    while (Date.now() < waitUntil) {
      const current = await supabase.from("stream_sessions").select("status,error,ice_servers").eq("id", created.data.id).maybeSingle();
      if (current.data?.status === "rejected" || current.data?.status === "failed") {
        setStatus("error");
        setError(current.data.error || "Live stream request was rejected.");
        return;
      }
      if (current.data?.ice_servers && (current.data.status === "connecting" || current.data.status === "live")) {
        iceServers = current.data.ice_servers;
        break;
      }
      await new Promise((resolve) => window.setTimeout(resolve, 400));
    }
    const pc = new RTCPeerConnection({ iceServers: iceFrom(iceServers) });
    pcRef.current = pc;
    pc.addTransceiver("video", { direction: "recvonly" });
    pc.ontrack = (event) => {
      if (videoRef.current) {
        videoRef.current.srcObject = event.streams[0] || new MediaStream([event.track]);
        videoRef.current.play().catch(() => undefined);
      }
      setStatus("live");
    };
    pc.onicecandidate = (event) => {
      if (event.candidate) sendSignal("ice", event.candidate.toJSON());
    };
    pc.onconnectionstatechange = () => {
      setStatus(pc.connectionState);
      if (pc.connectionState === "failed" || pc.connectionState === "disconnected") {
        setError("WebRTC connection failed. Return to Screenshot Mode or retry.");
        window.setTimeout(() => {
          if (reconnects.current >= 1) return;
          if (pcRef.current === pc && (pc.connectionState === "failed" || pc.connectionState === "disconnected")) {
            reconnects.current += 1;
            cleanup("reconnect").then(() => connect()).catch(() => undefined);
          }
        }, 1500);
      }
    };
    setStatus("waiting-for-offer");
    const channel = supabase.channel("live:" + deviceId, {
      config: { private: true, broadcast: { self: false } },
    });
    channel.on("broadcast", { event: "signal" }, (event) => {
      applySignal(event.payload || {}).catch((item) => setError(String(item.message || item)));
    });
    channel.on(
      "postgres_changes",
      { event: "*", schema: "public", table: "stream_sessions", filter: "id=eq." + created.data.id },
      (event) => {
        const row: any = event.new || {};
        if (row.status === "rejected" || row.status === "failed") {
          setStatus("error");
          setError(row.error || "Live stream request was rejected.");
        }
      }
    );
    channelRef.current = channel;
    await subscribeWithTimeout(channel, 2500);
    await pollSignals();
  }

  useEffect(() => {
    let cancelled = false;
    let poll = 0;
    let beat = 0;
    let stats = 0;
    (async () => {
      poll = window.setInterval(() => pollSignals().catch((item) => setError(String(item.message || item))), 400);
      beat = window.setInterval(async () => {
        if (!sessionRef.current) return;
        const row = await supabase.from("stream_sessions").select("status,error,ice_servers").eq("id", sessionRef.current).maybeSingle();
        if (row.data?.status === "rejected" || row.data?.status === "failed" || row.data?.status === "ended") {
          setStatus(row.data.status);
          setError(row.data.error || "Stream ended.");
        }
        await supabase
          .from("stream_sessions")
          .update({ viewer_heartbeat_at: new Date().toISOString(), quality: qualityRef.current, updated_at: new Date().toISOString() })
          .eq("id", sessionRef.current);
      }, 5000);
      stats = window.setInterval(() => readStats().catch(() => undefined), 1000);
      await connect();
      if (cancelled) return;
    })();
    const onLeave = () => {
      cleanup("dashboard closed");
    };
    window.addEventListener("pagehide", onLeave);
    window.addEventListener("beforeunload", onLeave);
    return () => {
      cancelled = true;
      window.clearInterval(poll);
      window.clearInterval(beat);
      window.clearInterval(stats);
      window.removeEventListener("pagehide", onLeave);
      window.removeEventListener("beforeunload", onLeave);
      cleanup("left live stream");
    };
  }, [deviceId, viewerId]);

  async function changeQuality(next: string) {
    setQuality(next);
    qualityRef.current = next;
    if (sessionRef.current) {
      await supabase.from("stream_sessions").update({ quality: next, updated_at: new Date().toISOString() }).eq("id", sessionRef.current);
      await sendSignal("quality", { id: next });
    }
  }

  async function fullscreen() {
    const node = videoRef.current;
    if (!node) return;
    if (node.requestFullscreen) await node.requestFullscreen();
  }

  return (
    <div className="grid gap-2">
      <video ref={videoRef} className="w-full rounded bg-black" playsInline muted autoPlay />
      <p className="text-xs text-slate-400">
        {status} · {fps} fps · {Math.round(bitrate / 1000)} kbps · {path}
      </p>
      {diag && <p className="text-xs text-slate-500">{diag}</p>}
      {error && <p className="text-sm text-rose-400">{error}</p>}
      {(status === "connecting" || status === "waiting-for-offer" || status === "negotiating") && (
        <p className="text-sm text-amber-300">Connecting live stream…</p>
      )}
      {(status === "disconnected" || status === "failed") && <p className="text-sm text-amber-300">Reconnecting…</p>}
      <div className="flex flex-wrap gap-2">
        <button
          className="rounded bg-slate-800 px-2 py-1 text-sm"
          onClick={async () => {
            reconnects.current = 0;
            await cleanup("reconnect");
            await connect();
          }}
        >
          Connect
        </button>
        <button
          className="rounded bg-slate-800 px-2 py-1 text-sm"
          onClick={async () => {
            await cleanup("viewer disconnected");
            setStatus("disconnected");
          }}
        >
          Disconnect
        </button>
        <button className="rounded bg-slate-800 px-2 py-1 text-sm" onClick={() => fullscreen()}>
          Fullscreen
        </button>
        <button className="rounded bg-cyan-800 px-2 py-1 text-sm" onClick={onBack}>
          Return to Screenshot Mode
        </button>
        <select className="rounded bg-slate-900 px-2 py-1 text-sm" value={quality} onChange={(event) => changeQuality(event.target.value)}>
          <option value="low">Low</option>
          <option value="balanced">Balanced</option>
          <option value="high">High</option>
          <option value="fullhd">Full HD</option>
        </select>
      </div>
    </div>
  );
}
