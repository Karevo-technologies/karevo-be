import { Request } from 'express';

export interface ClientContext {
  ip: string | null;
  userAgent: string | null;
  /** Chromium's client hints (Sec-CH-UA, Sec-CH-UA-Platform), when the browser sent them. */
  hints?: { brands: string | null; platform: string | null };
  /** The patient app runs installed (added to the home screen): it sends `X-Karevo-App: installed`. */
  installedApp?: boolean;
  /** Long-lived device cookie on patient sign-ins (D-45): tells a new browser from one seen before. */
  deviceToken?: string;
}

export function clientContext(req: Request): ClientContext {
  return {
    ip: req.ip ?? null,
    userAgent: req.get('user-agent') ?? null,
    hints: { brands: req.get('sec-ch-ua') ?? null, platform: req.get('sec-ch-ua-platform') ?? null },
    installedApp: req.get('x-karevo-app') === 'installed',
  };
}

// Order matters: most user agents also name Chrome and Safari. On iPhones and
// iPads every browser is Safari underneath, so look for each one's own token first.
const BROWSERS: [RegExp, string][] = [
  [/EdgA?\/|EdgiOS\/|Edg\//, 'Edge'],
  [/OPR\/|OPT\/|OPiOS\/|Opera/, 'Opera'],
  [/SamsungBrowser\//, 'Samsung Internet'],
  [/FBAN|FBAV|FB_IAB/, 'Facebook'],
  [/Instagram/, 'Instagram'],
  [/GSA\//, 'Google app'],
  [/CriOS\//, 'Chrome'],
  [/FxiOS\//, 'Firefox'],
  [/Firefox\//, 'Firefox'],
  // Android apps showing a web page (WhatsApp, Telegram, Gmail...) mark their WebView with "; wv)".
  [/; wv\)/, 'In-app browser'],
  [/Chrome\/|Chromium\//, 'Chrome'],
  [/Version\/[\d.]+.*Safari\//, 'Safari'],
];

const SYSTEMS: [RegExp, string][] = [
  [/Android/, 'Android'],
  [/iPhone|iPad|iPod/, 'iOS'],
  [/Windows/, 'Windows'],
  [/Mac OS X|Macintosh/, 'macOS'],
  [/CrOS/, 'ChromeOS'],
  [/Linux/, 'Linux'],
];

/** Brands in Sec-CH-UA, most specific first ("Google Chrome" is also sent by some browsers built on it). */
const HINT_BRANDS: [string, string][] = [
  ['Microsoft Edge', 'Edge'],
  ['Opera', 'Opera'],
  ['Opera GX', 'Opera'],
  ['Samsung Internet', 'Samsung Internet'],
  ['Brave', 'Brave'],
  ['Android WebView', 'In-app browser'],
  ['Google Chrome', 'Chrome'],
];

const HINT_PLATFORMS: Record<string, string> = {
  Android: 'Android',
  iOS: 'iOS',
  Windows: 'Windows',
  macOS: 'macOS',
  'Chrome OS': 'ChromeOS',
  ChromeOS: 'ChromeOS',
  Linux: 'Linux',
};

const match = (ua: string, table: [RegExp, string][]) => table.find(([re]) => re.test(ua))?.[1];

/** `"Chromium";v="124", "Google Chrome";v="124"` -> ["Chromium", "Google Chrome"] */
function brandsOf(header: string | null | undefined): string[] {
  if (!header) return [];
  return [...header.matchAll(/"([^"]+)"\s*;\s*v=/g)].map((m) => m[1]);
}

/**
 * Good-enough device naming for the Devices list and activity ("Chrome on
 * Android", "Chrome · Android"). Client hints win when sent: Chromium browsers
 * send them and they are exact, where user agents are frozen or shared.
 */
export function describeDevice(
  userAgent: string | null,
  hints?: ClientContext['hints'],
  installedApp = false,
): { deviceName: string; detail: string } {
  const ua = userAgent ?? '';
  const brands = brandsOf(hints?.brands);
  const hintedBrowser = HINT_BRANDS.find(([brand]) => brands.includes(brand))?.[1];
  const hintedOs = HINT_PLATFORMS[(hints?.platform ?? '').replace(/"/g, '').trim()];
  const os = hintedOs ?? match(ua, SYSTEMS) ?? 'Unknown OS';

  let browser = installedApp ? 'Karevo app' : (hintedBrowser ?? match(ua, BROWSERS));
  // A page shown inside an iPhone or iPad app: WebKit without Safari's own token.
  if (!browser && os === 'iOS' && /AppleWebKit/.test(ua)) browser = 'In-app browser';
  browser ??= 'Unknown browser';
  return { deviceName: `${browser} on ${os}`, detail: `${browser} · ${os}` };
}

/** `describeDevice` for a request's whole client context. */
export function deviceOf(client: ClientContext): { deviceName: string; detail: string } {
  return describeDevice(client.userAgent, client.hints, client.installedApp);
}
