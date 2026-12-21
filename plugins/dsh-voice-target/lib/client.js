/**
 * dsh-voice-target browser half.
 *
 * Watches the current main-view DSH session (uiSession.adapter.current) and
 * reports it to the host route so the local pstool voice overlay knows where
 * to queue dictated prompts. Reports are sent on every change, on tab
 * visibility, and on a slow heartbeat so a lost report or a host restart
 * converges on its own. Nothing renders: the plugin owns no slot entry.
 */
window.__ModuleLoader__.load({
  id: 'dsh-voice-target',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;

    const TARGET_ENDPOINT = '/plugins/dsh-voice-target/target';
    const DEFAULT_INTERVAL_MS = 15000;
    const DEFAULT_RETRY_MS = 3000;
    const DEFAULT_TIMEOUT_MS = 5000;
    const DEFAULT_WATCH_MS = 1000;
    const MAX_TITLE_CHARS = 1000;

    function positive(value, fallback) {
      return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
    }

    function apply(ctx, config) {
      const adapter = ctx.uiSession && ctx.uiSession.adapter;
      const current = adapter && adapter.current;
      if (current === undefined || current === null
        || typeof current.getSnapshot !== 'function' || typeof current.subscribe !== 'function') return;
      const intervalMs = positive(config && config.intervalMs, DEFAULT_INTERVAL_MS);
      const retryMs = positive(config && config.retryIntervalMs, DEFAULT_RETRY_MS);
      const timeoutMs = positive(config && config.timeoutMs, DEFAULT_TIMEOUT_MS);
      const watchMs = positive(config && config.watchIntervalMs, DEFAULT_WATCH_MS);
      const documentObject = typeof document !== 'undefined' ? document : undefined;
      const view = typeof window !== 'undefined' ? window : undefined;

      ctx.effect(() => {
        let disposed = false;
        let inFlight = false;
        let retryTimer;

        const readSessionId = () => {
          const binding = current.getSnapshot();
          const key = binding && binding.key;
          return typeof key === 'string' && key.length > 0 ? key : null;
        };

        const readState = () => {
          const title = documentObject && typeof documentObject.title === 'string'
            ? documentObject.title.slice(0, MAX_TITLE_CHARS)
            : null;
          const focused = documentObject !== undefined
            && typeof documentObject.hasFocus === 'function'
            && documentObject.hasFocus() === true;
          return { sessionId: readSessionId(), title, focused };
        };

        const pulse = () => {
          if (disposed || inFlight) return;
          if (retryTimer !== undefined) {
            clearTimeout(retryTimer);
            retryTimer = undefined;
          }
          const state = readState();
          const fingerprint = JSON.stringify(state);
          lastWatched = fingerprint;
          inFlight = true;
          let request;
          try {
            const init = {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(state),
              credentials: 'same-origin',
              keepalive: true,
            };
            if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
              init.signal = AbortSignal.timeout(timeoutMs);
            }
            request = fetch(TARGET_ENDPOINT, init);
          } catch (error) {
            request = Promise.reject(error);
          }
          Promise.resolve(request)
            .then((response) => {
              if (response === undefined || response === null || response.ok !== true) {
                throw new Error('HTTP ' + (response && response.status));
              }
            })
            .catch(() => {
              if (disposed) return;
              if (retryTimer === undefined) {
                retryTimer = setTimeout(() => {
                  retryTimer = undefined;
                  pulse();
                }, retryMs);
              }
            })
            .then(() => {
              inFlight = false;
              if (disposed) return;
              if (JSON.stringify(readState()) !== fingerprint) pulse();
            });
        };

        const unsubscribe = current.subscribe(pulse);
        const interval = setInterval(pulse, intervalMs);
        let lastWatched = JSON.stringify(readState());
        const watcher = setInterval(() => {
          const next = JSON.stringify(readState());
          if (next === lastWatched) return;
          lastWatched = next;
          pulse();
        }, watchMs);
        let onVisibility;
        let onFocus;
        let onBlur;
        if (documentObject && typeof documentObject.addEventListener === 'function') {
          onVisibility = () => {
            if (documentObject.visibilityState === 'visible') pulse();
          };
          documentObject.addEventListener('visibilitychange', onVisibility);
        }
        if (view && typeof view.addEventListener === 'function') {
          onFocus = () => pulse();
          onBlur = () => pulse();
          view.addEventListener('focus', onFocus);
          view.addEventListener('blur', onBlur);
        }
        pulse();

        return () => {
          disposed = true;
          if (retryTimer !== undefined) {
            clearTimeout(retryTimer);
            retryTimer = undefined;
          }
          clearInterval(interval);
          clearInterval(watcher);
          if (typeof unsubscribe === 'function') unsubscribe();
          if (onVisibility !== undefined) {
            documentObject.removeEventListener('visibilitychange', onVisibility);
          }
          if (onFocus !== undefined) {
            view.removeEventListener('focus', onFocus);
            view.removeEventListener('blur', onBlur);
          }
        };
      }, 'dsh-voice-target: report current session');
    }

    exports.inject = ['uiSession'];
    exports.apply = apply;
    return module.exports;
  },
});
