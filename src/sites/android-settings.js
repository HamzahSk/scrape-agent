/**
 * Contoh scraper aplikasi Android lewat adb/uiautomator.
 * Target default = package "Settings" yang selalu ada di emulator CI.
 */
import { scrapeResult } from '../core/result.js';
import { ScrapeError } from '../core/errors.js';

export default {
  name: 'android-settings',
  kind: 'android',
  target: 'com.android.settings',
  /**
   * @param {{ devices: Function, launchApp: Function, uiDump: Function, extractTexts: Function, serial?: string }} ctx
   */
  async run({ devices, launchApp, uiDump, extractTexts, serial }) {
    const connected = await devices(serial ? { serial } : {});
    const device = connected.find((item) => item.state === 'device');
    if (!device) {
      throw new ScrapeError('Tidak ada device/emulator aktif. Jalankan `adb devices` dan pastikan emulator boot.', {
        code: 'SCRAPE_NO_DEVICE',
      });
    }

    await launchApp(this.target, { serial: device.serial });
    await new Promise((resolve) => setTimeout(resolve, 2_000));

    const xml = await uiDump({ serial: device.serial });
    const texts = extractTexts(xml);
    if (texts.length === 0) {
      throw new ScrapeError('uiautomator dump kosong, UI mungkin belum siap', { code: 'SCRAPE_EMPTY_RESULT' });
    }

    return scrapeResult({
      source: 'android-settings',
      message: `UI ${this.target} berhasil dibaca`,
      result: {
        device: device.serial,
        model: device.model,
        package: this.target,
        nodeCount: (xml.match(/<node/g) ?? []).length,
        texts: texts.slice(0, 50),
      },
    });
  },
};
