export class RpcError extends Error {
  constructor(message, { method, code, data, transport = false } = {}) {
    super(message);
    this.method = method;
    this.code = code;
    this.data = data;
    this.transport = transport;
  }
}

export function createRpc(url, { fetchImpl = fetch, timeoutMs = 30_000 } = {}) {
  let id = 0;
  return async function rpc(method, params) {
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new RpcError(`${method}: ${error?.message ?? error}`, { transport: true });
    }
    if (!response.ok) {
      throw new RpcError(`${method}: HTTP ${response.status}`, { transport: true });
    }
    let body;
    try {
      body = await response.json();
    } catch (error) {
      throw new RpcError(`${method}: invalid JSON response (${error?.message ?? error})`, { transport: true });
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new RpcError(`${method}: malformed JSON-RPC response`, { transport: true });
    }
    if (body.error) {
      throw new RpcError(`${method}: ${body.error.message ?? 'error'}`, {
        method,
        code: body.error.code,
        data: body.error.data,
      });
    }
    if (!Object.prototype.hasOwnProperty.call(body, 'result')) {
      throw new RpcError(`${method}: JSON-RPC response missing result`, { transport: true });
    }
    return body.result;
  };
}

const REVERT_MESSAGE = /^(?:(?:execution|transaction|contract execution) reverted\b|revert(?:ed)?(?=$|:| 0x)|(?:vm exception while processing transaction|evm error):\s*revert(?:ed)?\b)/i;

function revertPayload({ code, message, data }) {
  if (code === 3 || REVERT_MESSAGE.test(message)) {
    return typeof data === 'string' ? data : '';
  }
  // Legacy OpenEthereum reports the revert marker in `data` on its VM execution error.
  if (code === -32015 && /^vm execution error\.?$/i.test(message) && typeof data === 'string') {
    return /^reverted (0x(?:[0-9a-f]{2})*)$/i.exec(data)?.[1];
  }
  return undefined;
}

// Undefined means an RPC failure. A revert can have an empty payload.
export function executionRevertData(error) {
  if (!(error instanceof RpcError) || error.transport || (error.method && error.method !== 'eth_call')) {
    return undefined;
  }
  const message = error.message.replace(/^eth_call:\s*/i, '').trim();
  const { code, data } = error;
  if (code === -32603 && /^internal (?:json-rpc )?error\.?$/i.test(message)) {
    const original = data?.originalError ?? data;
    if (original && typeof original === 'object') {
      return revertPayload(original);
    }
  }
  return revertPayload({ code, message, data });
}

export function isExecutionRevert(error) {
  return executionRevertData(error) !== undefined;
}
