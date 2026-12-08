/**
 * WebUSB transport for Phomymo
 */

import { sleep } from './utils/timers.js';

// Known USB IDs for Phomemo printers
const USB_DEVICE_FILTERS = [
  // Standard Phomemo printers (M110, M220, etc.)
  { vendorId: 0x0483, productId: 0x5740 },
  { vendorId: 0x0483 }, // Any device from this vendor
  // PM-241 shipping label printer
  { vendorId: 0x2e3c, productId: 0x5750 },
  { vendorId: 0x2e3c }, // Any device from this vendor
];

// Status query for paper (same command as over Bluetooth); the answer is 1A 06 88 (out) or 1A 06 89
const PAPER_QUERY = new Uint8Array([0x1F, 0x11, 0x11]);

// Chunk size and delay for USB transfers
const CHUNK_SIZE = 512;
const CHUNK_DELAY = 20;

// Singleton instance for persistent connection
let sharedInstance = null;

/**
 * USB Transport class for WebUSB API
 */
export class USBTransport {
  constructor() {
    this.device = null;
    this.endpointOut = null;
    this.connected = false;

    this.onDisconnect = null;
  }

  /**
   * Get shared instance (singleton pattern for persistent connection)
   */
  static getShared() {
    if (!sharedInstance) {
      sharedInstance = new USBTransport();
    }
    return sharedInstance;
  }

  /**
   * Check if WebUSB is available
   */
  static isAvailable() {
    return 'usb' in navigator;
  }

  /**
   * Try to reconnect to a previously authorized device
   */
  async tryReconnect() {
    // If already connected, verify connection
    if (this.connected && this.device) {
      console.log('Already connected to', this.device.productName);
      return true;
    }

    // Try to get previously authorized devices
    try {
      const devices = await navigator.usb.getDevices();
      console.log('Found authorized USB devices:', devices.length);

      // Get known vendor IDs from filter list
      const knownVendorIds = [...new Set(USB_DEVICE_FILTERS.map(f => f.vendorId))];

      for (const device of devices) {
        if (knownVendorIds.includes(device.vendorId)) {
          console.log('Found authorized Phomemo device:', device.productName);
          try {
            await this.connectToDevice(device);
            return true;
          } catch (e) {
            console.log('Could not connect to', device.productName);
          }
        }
      }
    } catch (e) {
      console.log('getDevices failed:', e.message);
    }

    return false;
  }

  /**
   * Connect to a Phomemo printer via USB
   * @param {Object} options - Connection options (unused for USB, for API consistency)
   */
  async connect(options = {}) {
    if (!USBTransport.isAvailable()) {
      throw new Error('WebUSB is not supported in this browser');
    }

    // Try to reconnect to existing device first
    if (await this.tryReconnect()) {
      return true;
    }

    try {
      // Request device - show picker
      console.log('Requesting USB device...');
      this.device = await navigator.usb.requestDevice({
        filters: USB_DEVICE_FILTERS
      });

      console.log(`Selected device: ${this.device.productName || 'USB Device'}`);

      await this.connectToDevice(this.device);
      return true;
    } catch (error) {
      console.error('USB connection error:', error);
      throw error;
    }
  }

  /**
   * Connect to a specific device (used for initial connect and reconnect)
   */
  async connectToDevice(device) {
    this.device = device;

    // Open device
    await this.device.open();

    // Select configuration
    if (this.device.configuration === null) {
      await this.device.selectConfiguration(1);
    }

    // Find and claim printer interface
    let interfaceNum = 0;
    this.isPrinterClass = false;
    for (const iface of this.device.configuration.interfaces) {
      for (const alt of iface.alternates) {
        if (alt.interfaceClass === 7) { // Printer class
          interfaceNum = iface.interfaceNumber;
          this.isPrinterClass = true;
          break;
        }
      }
    }
    this.interfaceNumber = interfaceNum;

    await this.device.claimInterface(interfaceNum);
    console.log(`Claimed interface ${interfaceNum}`);

    // Find OUT endpoint, and an IN endpoint for status replies if the printer has one
    const iface = this.device.configuration.interfaces[interfaceNum];
    this.endpointIn = null;
    for (const alt of iface.alternates) {
      for (const endpoint of alt.endpoints) {
        if (endpoint.direction === 'out' && !this.endpointOut) {
          this.endpointOut = endpoint.endpointNumber;
        }
        if (endpoint.direction === 'in' && endpoint.type !== 'interrupt' && !this.endpointIn) {
          this.endpointIn = endpoint.endpointNumber;
        }
      }
    }

    if (!this.endpointOut) {
      throw new Error('No OUT endpoint found');
    }

    this.connected = true;
    this.printerInfo = { paper: null };
    console.log('USB connected to', this.device.productName, this.endpointIn ? '(status replies on)' : '(no status endpoint)');
    // The status channel is only opened when a paper query is first sent (not for every printer:
    // an IN read held open all the time is one more thing cheap firmware can trip over).
  }

  /**
   * Keep one read open on the IN endpoint and parse status messages (1A type value).
   * The printer answers status queries here, and some models report "paper out" on their own.
   */
  async readStatusLoop() {
    const device = this.device;
    while (this.connected && this.device === device && this.endpointIn) {
      let result;
      try {
        result = await device.transferIn(this.endpointIn, 64);
      } catch {
        break; // device closed or unplugged
      }
      const data = result?.data;
      if (result?.status !== 'ok' || !data || data.byteLength === 0) {
        await this.delay(200); // avoid a busy loop on empty reads or stalls
        continue;
      }
      this.handleStatus(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    }
  }

  handleStatus(bytes) {
    for (let i = 0; i + 2 < bytes.length; i++) {
      if (bytes[i] !== 0x1A) continue;
      if (bytes[i + 1] === 0x06) {
        const paper = bytes[i + 2] === 0x88 ? 'out' : 'ok';
        this.printerInfo.paper = paper;
        if (this._paperWaiter) {
          const resolve = this._paperWaiter;
          this._paperWaiter = null;
          resolve(paper);
        }
      }
      i += 2;
    }
  }

  /**
   * Ask the printer whether it has paper.
   * @param {number} timeoutMs - How long to wait for the answer
   * @returns {Promise<'ok'|'out'|null>} null when the printer cannot or did not answer
   */
  async getPaperStatus(timeoutMs = 700) {
    if (!this.connected || !this.endpointIn) return null;
    if (!this.statusLoop) {
      const loop = this.readStatusLoop().finally(() => {
        if (this.statusLoop === loop) this.statusLoop = null;
      });
      this.statusLoop = loop;
    }
    const answer = new Promise(resolve => { this._paperWaiter = resolve; });
    try {
      await this.send(PAPER_QUERY);
    } catch {
      this._paperWaiter = null;
      return null;
    }
    const result = await Promise.race([answer, this.delay(timeoutMs).then(() => null)]);
    this._paperWaiter = null;
    return result;
  }

  /**
   * Disconnect from device
   */
  async disconnect() {
    if (this.device) {
      try {
        await this.device.close();
      } catch (e) {
        console.warn('Error closing device:', e);
      }
    }
    this.connected = false;
    this.device = null;
    this.endpointOut = null;
    this.endpointIn = null;
  }

  /**
   * Close the device and open it again (new claim, endpoints and status channel).
   */
  async reopen(device) {
    this.connected = false;
    this._paperWaiter?.(null);
    this.statusLoop = null; // the old loop ends when the device closes
    try { await device.close(); } catch { /* already closed */ }
    this.endpointOut = null;
    this.endpointIn = null;
    await this.connectToDevice(device);
  }

  /**
   * Send data to the printer
   */
  async send(data) {
    if (!this.connected || !this.device || !this.endpointOut) {
      throw new Error('Not connected');
    }

    const buffer = data instanceof Uint8Array ? data : new Uint8Array(data);
    try {
      const result = await this.device.transferOut(this.endpointOut, buffer);
      if (result?.status === 'stall') throw new Error('USB endpoint stalled');
    } catch (error) {
      // A halted endpoint can be cleared; try once more before giving up.
      console.warn('USB send failed, clearing the endpoint and retrying once:', error.message);
      try {
        await this.device.clearHalt('out', this.endpointOut);
      } catch {
        // Nothing to clear, or the device is gone; the retry below tells which.
      }
      try {
        const result = await this.device.transferOut(this.endpointOut, buffer);
        if (result?.status === 'stall') throw new Error('USB endpoint stalled');
      } catch (retryError) {
        // Chrome's handle to the device can get stuck while the printer itself is fine (a page
        // reload then fixes it). Close the device, open it afresh and try once more.
        console.warn('USB send failed again; reopening the device:', retryError.message);
        const device = this.device;
        try {
          await this.reopen(device);
          const result = await this.device.transferOut(this.endpointOut, buffer);
          if (result?.status === 'stall') throw new Error('USB endpoint stalled');
        } catch (reopenError) {
          console.warn('USB send failed after reopening; closing the connection:', reopenError.message);
          this.connected = false;
          this.device = null;
          this.endpointOut = null;
          this.endpointIn = null;
          try { await device?.close(); } catch { /* already gone */ }
          throw new Error('The printer stopped responding over USB. Reload the page; if that does not help, switch the printer off and on.');
        }
      }
    }
  }

  /**
   * Send data in chunks with delays
   */
  async sendChunked(data, onProgress = null) {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    const totalChunks = Math.ceil(bytes.length / CHUNK_SIZE);

    for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
      const chunk = bytes.slice(i, Math.min(i + CHUNK_SIZE, bytes.length));
      await this.send(chunk);
      await this.delay(CHUNK_DELAY);

      if (onProgress) {
        const chunkNum = Math.floor(i / CHUNK_SIZE) + 1;
        const progress = Math.round((i + chunk.length) / bytes.length * 100);
        onProgress(chunkNum, totalChunks, progress);
      }
    }
  }

  /**
   * Delay helper
   */
  delay(ms) {
    return sleep(ms); // keeps running in a background tab
  }

  /**
   * Check if connected
   */
  isConnected() {
    return this.connected;
  }

  /**
   * Get device name
   */
  getDeviceName() {
    return this.device?.productName || 'USB Printer';
  }
}
