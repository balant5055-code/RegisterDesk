export async function register() {
  // Gate on Node.js runtime — Firebase Admin SDK and Razorpay are Node.js-only;
  // this prevents import errors if the Edge runtime also loads this file.
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    // PL-A9B · P1-2 — in the emulator profile, verify THIS process's resolved environment before anything else loads:
    // a live payment / email / storage / admin value (or an empty AWS key, which falls back to the machine's credential
    // chain) stops the server. Names only are reported, never values. Production never sets the emulator flag.
    if (process.env.NEXT_PUBLIC_FIREBASE_EMULATOR === 'true') {
      const { assertEmulatorIsolation } = await import('./lib/emulatorIsolation')
      assertEmulatorIsolation(process.env)
    }
    await import('./lib/env')
  }
}
