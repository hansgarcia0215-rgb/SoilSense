/**
 * services.js — Python microservice URLs + cold-start helpers
 *
 * Why it exists:
 *   On Render's free plan, the image-processing and fuzzy-engine services
 *   "sleep" after ~15 minutes without traffic. The first request after that
 *   takes 30–90 seconds while the service boots. Instead of making users
 *   open the service URLs manually, the backend:
 *     1. Wakes both services automatically (warmUpServices) as soon as the
 *        app is opened and again when an assessment starts.
 *     2. Retries calls that fail because a service is still booting
 *        (postWithColdStartRetry).
 */

const axios = require('axios');

const isProduction = process.env.NODE_ENV === 'production';

const serviceUrl = (key, productionUrl, localUrl) => {
  const configuredUrl = process.env[key]?.trim().replace(/\/+$/, '');
  if (configuredUrl && !(isProduction && /localhost|127\.0\.0\.1/.test(configuredUrl))) {
    return configuredUrl;
  }
  return isProduction ? productionUrl : localUrl;
};

const IMAGE_PROCESSING_URL = serviceUrl(
  'IMAGE_PROCESSING_URL',
  'https://soilsense-image-processing.onrender.com',
  'http://localhost:5001'
);
const FUZZY_ENGINE_URL = serviceUrl(
  'FUZZY_ENGINE_URL',
  'https://soilsense-fuzzy-engine.onrender.com',
  'http://localhost:5002'
);
const SERVICE_API_KEY = process.env.SERVICE_API_KEY;

const serviceHeaders = () => (SERVICE_API_KEY ? { 'X-Service-Api-Key': SERVICE_API_KEY } : {});

// ─── Warm-up ─────────────────────────────────────────────────────────────────
// Long enough to cover a full Render cold start.
const WARMUP_TIMEOUT_MS = 90000;
// Don't re-ping more often than this (services stay awake ~15 min after a hit).
const WARMUP_COOLDOWN_MS = 5 * 60 * 1000;

let lastWarmupAt = 0;
let inFlightWarmup = null;

/**
 * Ping both Python services' /health endpoints so Render boots them.
 * Safe to call often: concurrent calls share one request and calls within
 * the cooldown window are skipped. Never throws.
 *
 * @param {Object}  [opts]
 * @param {boolean} [opts.force=false] - ignore the cooldown
 * @returns {Promise<{imageProcessing: boolean, fuzzyEngine: boolean} | null>}
 */
function warmUpServices({ force = false } = {}) {
  if (inFlightWarmup) return inFlightWarmup;
  if (!force && Date.now() - lastWarmupAt < WARMUP_COOLDOWN_MS) {
    return Promise.resolve(null);
  }

  const ping = url => axios
    .get(`${url}/health`, { timeout: WARMUP_TIMEOUT_MS })
    .then(() => true)
    .catch(err => {
      console.warn(`[Warmup] ${url} did not respond: ${err.message}`);
      return false;
    });

  inFlightWarmup = Promise.all([ping(IMAGE_PROCESSING_URL), ping(FUZZY_ENGINE_URL)])
    .then(([imageProcessing, fuzzyEngine]) => {
      if (imageProcessing && fuzzyEngine) lastWarmupAt = Date.now();
      return { imageProcessing, fuzzyEngine };
    })
    .finally(() => { inFlightWarmup = null; });

  return inFlightWarmup;
}

// ─── Cold-start aware POST ───────────────────────────────────────────────────
const RETRYABLE_STATUS = new Set([502, 503, 504]);

const isColdStartError = err => {
  if (err.response) return RETRYABLE_STATUS.has(err.response.status);
  // No response at all: timeout, connection reset/refused while booting
  return ['ECONNABORTED', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ERR_BAD_RESPONSE']
    .includes(err.code) || /timeout/i.test(err.message || '');
};

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * axios.post with retries for errors caused by a sleeping service.
 *
 * @param {string}   url
 * @param {*|Function} data - request body, or a function returning a fresh body
 *                            (needed for streams like FormData, which can't be resent)
 * @param {Object}   config - axios config (headers, timeout, ...)
 * @param {Object}   [opts]
 * @param {number}   [opts.retries=2]
 * @param {number}   [opts.retryDelayMs=5000]
 * @param {string}   [opts.label]
 */
async function postWithColdStartRetry(url, data, config = {}, { retries = 2, retryDelayMs = 5000, label = url } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const body = typeof data === 'function' ? data() : data;
    const headers = { ...(config.headers || {}), ...(body?.getHeaders ? body.getHeaders() : {}) };
    try {
      return await axios.post(url, body, { ...config, headers });
    } catch (err) {
      lastErr = err;
      if (attempt === retries || !isColdStartError(err)) throw err;
      console.warn(`[ColdStart] ${label} attempt ${attempt + 1} failed (${err.message}); retrying in ${retryDelayMs}ms`);
      await sleep(retryDelayMs);
    }
  }
  throw lastErr;
}

module.exports = {
  IMAGE_PROCESSING_URL,
  FUZZY_ENGINE_URL,
  SERVICE_API_KEY,
  serviceHeaders,
  warmUpServices,
  postWithColdStartRetry,
};
