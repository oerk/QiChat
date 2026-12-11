/** 向 Worker 拉取 ICE 服务器（STUN，按配置可能带 TURN） */
export async function fetchIceServers(roomId: string): Promise<RTCIceServer[]> {
  try {
    const res = await fetch(`/api/rooms/${roomId}/ice`);
    if (!res.ok) return fallback();
    const data = (await res.json()) as { iceServers?: RTCIceServer[] };
    return data.iceServers?.length ? data.iceServers : fallback();
  } catch {
    return fallback();
  }
}

/** 兜底：Cloudflare STUN 永远免费、不需要任何密钥 */
function fallback(): RTCIceServer[] {
  return [{ urls: "stun:stun.cloudflare.com:3478" }];
}
