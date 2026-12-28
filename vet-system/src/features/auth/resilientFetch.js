const REQUEST_TIMEOUT_MS = 10_000;
const READ_RETRY_DELAYS_MS = [500, 1_250];
const inFlightReads = new Map();

function wait(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function retryDelay(attempt) {
  return READ_RETRY_DELAYS_MS[attempt] + Math.floor(Math.random() * 250);
}

function shouldRetryResponse(status) {
  return status === 408 || (status >= 500 && status <= 599);
}

function networkError(method, cause) {
  if (method !== 'GET') {
    return new Error('The service did not respond. This action may have succeeded; check its status before trying again.');
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return new Error('Your device appears to be offline. Reconnect, then retry loading this information.');
  }
  if (cause?.name === 'AbortError') {
    return new Error('The clinic service timed out after retrying. Check your connection, then try again.');
  }
  return new Error('Could not reach the clinic service after retrying. Check your connection, then try again.');
}

async function fetchWithRetry(path, init, method) {
  const maxAttempts = method === 'GET' ? READ_RETRY_DELAYS_MS.length + 1 : 1;
  let lastError;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    let response;
    let responseBody;

    try {
      response = await fetch(path, { ...init, signal: controller.signal });
      responseBody = await response.arrayBuffer();
    } catch (error) {
      clearTimeout(timeoutId);
      lastError = error;
      if (attempt === maxAttempts - 1) throw networkError(method, error);
      await wait(retryDelay(attempt));
      continue;
    }

    clearTimeout(timeoutId);
    if (method === 'GET' && shouldRetryResponse(response.status) && attempt < maxAttempts - 1) {
      await wait(retryDelay(attempt));
      continue;
    }
    const bodylessStatus = [204, 205, 304].includes(response.status);
    return new Response(bodylessStatus ? null : responseBody, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }

  throw networkError(method, lastError);
}

export async function fetchResilient(path, init, method) {
  if (method !== 'GET') return fetchWithRetry(path, init, method);
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw networkError(method);
  }

  let pending = inFlightReads.get(path);
  if (!pending) {
    pending = fetchWithRetry(path, init, method);
    inFlightReads.set(path, pending);
  }

  try {
    return (await pending).clone();
  } finally {
    if (inFlightReads.get(path) === pending) inFlightReads.delete(path);
  }
}
