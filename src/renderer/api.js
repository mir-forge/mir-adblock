let _ctx = null;

export function setPluginContext(ctx) {
  _ctx = ctx;
}

export function getPluginContext() {
  return _ctx;
}

export async function invoke(channel, ...args) {
  if (!_ctx) throw new Error('mir-adblock plugin context not initialized');
  const res = await _ctx.ipc.invoke(channel, ...args);
  if (res && typeof res === 'object' && 'ok' in res) {
    if (!res.ok) throw new Error(res.error || 'operation failed');
    return res.data;
  }
  return res;
}

export function notify(text, type = 'info') {
  try {
    _ctx?.notify?.(text, type);
  } catch {
    // ignore
  }
}

/** Subscribe to main-process state pushes; returns an unsubscribe function. */
export function onChanged(handler) {
  try {
    const off = _ctx?.ipc?.on?.('adblock:changed', handler);
    return typeof off === 'function' ? off : () => {};
  } catch {
    return () => {};
  }
}
