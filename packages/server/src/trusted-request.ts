/** Obsidian's own pages on a computer, on an iPhone and on Android. */
const OBSIDIAN_ORIGINS = ["app://obsidian.md", "capacitor://localhost", "http://localhost"];

/**
 * A website that is open on a trusted device can make its browser call the relay. The browser then sends the website's origin,
 * or, when the website points its own domain at the relay, that domain as the host.
 */
export function isSentByWebsite(request: Request): boolean {
  const origin = request.headers.get("Origin");
  const isWebsiteOrigin = origin !== null && !OBSIDIAN_ORIGINS.includes(origin);
  return isWebsiteOrigin || !isTailscaleHost(new URL(request.url).hostname);
}

/** True for a Tailscale IP address, a full Tailscale name and a short one such as "pi", which no website can own. */
function isTailscaleHost(hostname: string): boolean {
  const isIpAddress = /^[\d.]+$/.test(hostname) || hostname.startsWith("[");
  return isIpAddress || hostname.endsWith(".ts.net") || !hostname.includes(".");
}
