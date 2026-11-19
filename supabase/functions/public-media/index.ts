// Retired public addresses always fail closed, including callers with sessions.
export function servePublicMedia() {
  return new Response(null, { status: 410, headers: { "cache-control": "no-store" } });
}
