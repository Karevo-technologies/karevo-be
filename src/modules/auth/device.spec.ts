import { describeDevice } from './device';

const UA = {
  chromeAndroid: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  chromeIphone:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1',
  safariIphone:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Mobile/15E148 Safari/604.1',
  appOnIphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
  firefoxIphone:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/132.0 Mobile/15E148 Safari/605.1.15',
  edgeAndroid:
    'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 EdgA/131.0.0.0',
  samsungAndroid:
    'Mozilla/5.0 (Linux; Android 14; SAMSUNG SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0.0.0 Mobile Safari/537.36',
  whatsappAndroid:
    'Mozilla/5.0 (Linux; Android 13; SM-A135F Build/TP1A.220624.014; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/119.0.6045.163 Mobile Safari/537.36',
  chromeWindows: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  edgeWindows:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
  firefoxWindows: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0',
  safariMac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
  // Chrome on Android with "Desktop site" ticked.
  desktopSiteAndroid: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
};

describe('describeDevice', () => {
  it.each([
    ['chromeAndroid', 'Chrome on Android'],
    ['chromeIphone', 'Chrome on iOS'],
    ['safariIphone', 'Safari on iOS'],
    ['appOnIphone', 'In-app browser on iOS'],
    ['firefoxIphone', 'Firefox on iOS'],
    ['edgeAndroid', 'Edge on Android'],
    ['samsungAndroid', 'Samsung Internet on Android'],
    ['whatsappAndroid', 'In-app browser on Android'],
    ['chromeWindows', 'Chrome on Windows'],
    ['edgeWindows', 'Edge on Windows'],
    ['firefoxWindows', 'Firefox on Windows'],
    ['safariMac', 'Safari on macOS'],
  ] as [keyof typeof UA, string][])('%s is "%s"', (key, expected) => {
    expect(describeDevice(UA[key]).deviceName).toBe(expected);
  });

  it('never calls an Android phone Safari', () => {
    for (const ua of [UA.chromeAndroid, UA.edgeAndroid, UA.samsungAndroid, UA.whatsappAndroid]) {
      expect(describeDevice(ua).deviceName).not.toMatch(/Safari/);
    }
  });

  it('believes client hints over the user agent', () => {
    const android = { brands: '"Chromium";v="131", "Google Chrome";v="131", "Not_A Brand";v="24"', platform: '"Android"' };
    expect(describeDevice(UA.desktopSiteAndroid, android).deviceName).toBe('Chrome on Android');
    const edge = { brands: '"Microsoft Edge";v="131", "Chromium";v="131", "Not_A Brand";v="24"', platform: '"Windows"' };
    expect(describeDevice(UA.chromeWindows, edge).deviceName).toBe('Edge on Windows');
  });

  it('falls back to the user agent when the hints name no browser it knows', () => {
    const hints = { brands: '"Chromium";v="131", "Not_A Brand";v="24"', platform: '"Unknown"' };
    expect(describeDevice(UA.samsungAndroid, hints).deviceName).toBe('Samsung Internet on Android');
  });

  it('names the installed Karevo app', () => {
    expect(describeDevice(UA.chromeAndroid, undefined, true).deviceName).toBe('Karevo app on Android');
    expect(describeDevice(UA.appOnIphone, undefined, true).deviceName).toBe('Karevo app on iOS');
  });

  it('copes without a user agent', () => {
    expect(describeDevice(null)).toEqual({ deviceName: 'Unknown browser on Unknown OS', detail: 'Unknown browser · Unknown OS' });
  });
});
