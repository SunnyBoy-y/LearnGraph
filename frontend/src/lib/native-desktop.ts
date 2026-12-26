declare global {
  interface Window {
    /** Set by the cookie-protected native host before any SPA scripts run. */
    __LEARNGRAPH_DESKTOP__?: boolean
  }
}

/** Auth must recognize the native host before deployment queries can run. */
export function isNativeDesktopHost(): boolean {
  return import.meta.env.MODE === 'desktop' ||
    (typeof window !== 'undefined' && window.__LEARNGRAPH_DESKTOP__ === true)
}
