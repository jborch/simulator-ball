// The server's headless Chrome, shared by the camera streams (cameras.ts) and the camera masks
// (masks.ts): launched on first use, and again after it dies.
import type { Browser } from 'puppeteer';

const CHROME_ARGS = [
  // Keep rendering and timers at full speed although nobody looks at the page.
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
  '--disable-backgrounding-occluded-windows',
  // Use the GPU even if Chrome doesn't trust its driver; WebGL in software is far too slow.
  '--ignore-gpu-blocklist',
  '--enable-gpu',
  '--autoplay-policy=no-user-gesture-required',
  '--mute-audio',
];

export class Chrome {
  private browser: Promise<Browser> | null = null;
  private stopped = false;

  constructor(private readonly opts: { args?: string[]; log: (msg: string) => void }) {}

  get(): Promise<Browser> {
    if (this.stopped) return Promise.reject(new Error('Chrome is stopped'));
    if (!this.browser) {
      const launching = (async () => {
        const { default: puppeteer } = await import('puppeteer');
        const browser = await puppeteer.launch({
          headless: true,
          args: [...CHROME_ARGS, ...(this.opts.args ?? [])],
          // We stop Chrome ourselves on shutdown (index.ts); Puppeteer still kills it if Node exits.
          handleSIGINT: false,
          handleSIGTERM: false,
          handleSIGHUP: false,
        });
        this.opts.log(`chrome: started ${await browser.version()}`);
        browser.on('disconnected', () => {
          if (this.browser === launching) this.browser = null;
          if (!this.stopped) this.opts.log('chrome: browser exited');
        });
        return browser;
      })();
      this.browser = launching;
      launching.catch(() => {
        if (this.browser === launching) this.browser = null;
      });
    }
    return this.browser;
  }

  async close(): Promise<void> {
    this.stopped = true;
    const browser = await this.browser?.catch(() => null);
    this.browser = null;
    await browser?.close().catch(() => {});
  }
}
